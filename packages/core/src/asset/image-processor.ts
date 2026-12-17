import { GifUtil } from "@miaowfish/gifwrap";
import { Jimp } from "jimp";
import type { Logger } from "koishi";

import type { Config } from "../config";
import { formatSize } from "../shared/utils";
import { assertImageBudget } from "./image-budget";

const yieldEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * 带并发限流与事件循环让出的图像/GIF 处理器，防止大图或动图解码阻塞 Koishi 主事件循环。
 */
export class ImageProcessor {
    private static readonly MAX_COMPRESSION_ATTEMPTS = 5;
    private activeJobs = 0;
    private readonly queue: Array<() => void> = [];

    constructor(
        private readonly config: Config["image"],
        private readonly logger: Logger,
        private readonly maxConcurrency = 2,
    ) {}

    private async withSlot<T>(task: () => Promise<T>): Promise<T> {
        if (this.activeJobs >= this.maxConcurrency) {
            if (this.queue.length >= this.maxConcurrency * 4) throw new Error("图片处理队列已满");
            await new Promise<void>((resolve) => this.queue.push(resolve));
        } else this.activeJobs++;
        try {
            return await task();
        } finally {
            const next = this.queue.shift();
            if (next) next();
            else this.activeJobs--;
        }
    }

    public async process(buffer: Buffer, mime: string): Promise<Buffer> {
        return this.withSlot(async () => {
            assertImageBudget(buffer, mime);
            await yieldEventLoop();
            if (mime === "image/gif") {
                try {
                    const gif = await GifUtil.read(buffer);
                    if (this.config.gifProcessingStrategy === "stitch") return await this.processGifStitch(gif);
                    if (this.config.gifProcessingStrategy === "firstFrame") return await this.processGifFirstFrame(gif);
                    return buffer;
                } catch {
                    this.logger.debug("GIF 处理失败，尝试静态图片解码");
                }
            }
            return this.compressAndResizeImage(buffer);
        });
    }

    private async compressAndResizeImage(buffer: Buffer): Promise<Buffer> {
        const jimpInstance = await Jimp.read(buffer);
        const { targetSize } = this.config;

        if (jimpInstance.width > targetSize || jimpInstance.height > targetSize) {
            const ratio = Math.min(targetSize / jimpInstance.width, targetSize / jimpInstance.height);
            const newWidth = Math.round(jimpInstance.width * ratio);
            const newHeight = Math.round(jimpInstance.height * ratio);
            jimpInstance.resize({ w: newWidth, h: newHeight });
            await yieldEventLoop();
        }

        const maxSizeBytes = this.config.maxSizeMB * 1024 * 1024;
        let quality = 90;
        let compressedBuffer: Buffer = buffer;

        for (let i = 0; i < ImageProcessor.MAX_COMPRESSION_ATTEMPTS; i++) {
            compressedBuffer = await jimpInstance.getBuffer("image/jpeg", { quality });
            if (compressedBuffer.length <= maxSizeBytes) {
                this.logger.debug(`图片压缩成功，质量: ${quality}, 大小: ${formatSize(compressedBuffer.length)}`);
                return compressedBuffer;
            }
            quality -= 10;
            this.logger.debug(`压缩后大小为 ${formatSize(compressedBuffer.length)}，超出限制，降低质量至 ${quality} 重试...`);
            await yieldEventLoop();
        }

        this.logger.warn(`无法将图片压缩到 ${this.config.maxSizeMB}MB 以下，将使用最后一次压缩结果`);
        return compressedBuffer;
    }

    private async processGifFirstFrame(gif: any): Promise<Buffer> {
        const firstFrame = gif.frames[0];
        const { targetSize } = this.config;

        const jimpFrame = new Jimp({
            width: firstFrame.bitmap.width,
            height: firstFrame.bitmap.height,
            color: 0x00000000,
        });
        jimpFrame.bitmap.data = Buffer.from(firstFrame.bitmap.data);

        if (jimpFrame.width > targetSize || jimpFrame.height > targetSize) {
            const ratio = Math.min(targetSize / jimpFrame.width, targetSize / jimpFrame.height);
            const newWidth = Math.round(jimpFrame.width * ratio);
            const newHeight = Math.round(jimpFrame.height * ratio);
            jimpFrame.resize({ w: newWidth, h: newHeight });
        }

        return jimpFrame.getBuffer("image/jpeg", { quality: 85 });
    }

    private async processGifStitch(gif: Awaited<ReturnType<typeof GifUtil.read>>): Promise<Buffer> {
        const { gifFramesToExtract, targetSize } = this.config;
        const totalFrames = gif.frames.length;

        if (totalFrames <= 1) {
            return this.processGifFirstFrame(gif);
        }

        const maxFrames = Math.min(gifFramesToExtract, totalFrames, 9);
        const frameIndices = Array.from({ length: maxFrames }, (_, i) => Math.floor(i * (totalFrames / maxFrames)));
        const thumbSize = Math.min(320, targetSize);

        const frames: Array<InstanceType<typeof Jimp>> = [];
        for (const frameIndex of frameIndices) {
            const frame = gif.frames[frameIndex];
            const ratio = Math.min(thumbSize / frame.bitmap.width, thumbSize / frame.bitmap.height, 1.0);
            const newWidth = Math.round(frame.bitmap.width * ratio);
            const newHeight = Math.round(frame.bitmap.height * ratio);

            const thumb = new Jimp({ width: newWidth, height: newHeight, color: 0x00000000 });
            if (ratio < 1) {
                const tempJimp = new Jimp({ width: frame.bitmap.width, height: frame.bitmap.height, color: 0x00000000 });
                tempJimp.bitmap.data = Buffer.from(frame.bitmap.data);
                tempJimp.resize({ w: newWidth, h: newHeight });
                thumb.bitmap.data = Buffer.from(tempJimp.bitmap.data);
            } else {
                thumb.bitmap.data = Buffer.from(frame.bitmap.data);
            }
            frames.push(thumb);
            await yieldEventLoop();
        }

        const cols = Math.ceil(Math.sqrt(frames.length));
        const rows = Math.ceil(frames.length / cols);
        const frameWidth = frames[0].width;
        const frameHeight = frames[0].height;
        const canvas = new Jimp({ width: cols * frameWidth, height: rows * frameHeight, color: 0xffffffff });

        for (let i = 0; i < frames.length; i++) {
            canvas.composite(frames[i], (i % cols) * frameWidth, Math.floor(i / cols) * frameHeight);
        }

        if (canvas.width > targetSize || canvas.height > targetSize) {
            const ratio = Math.min(targetSize / canvas.width, targetSize / canvas.height);
            canvas.resize({ w: Math.round(canvas.width * ratio), h: Math.round(canvas.height * ratio) });
        }

        return canvas.getBuffer("image/jpeg", { quality: 80 });
    }
}
