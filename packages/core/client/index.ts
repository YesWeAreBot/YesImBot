import { Schema, store, useConfig } from "@koishijs/client";
import { computed, defineComponent, h, ref, resolveComponent, shallowRef, watch } from "vue";

import { configFieldLabel, createConfigLayout, readConfigEntry, writeConfigEntry } from "./config-layout";
import type { ConfigEntry, ConfigGroup } from "./config-layout";
import { englishSchema, fieldsEn, sectionsEn } from "./english";
import { ModelGroups } from "./model-groups";
import { SearchEngineSelection } from "./search-engine-selection";

import "./section.css";

const english = () => useConfig().value.locale?.toLowerCase().split("-")[0] === "en";
const sectionLabel = (item: { id: string; label: string }) => (english() ? (sectionsEn[item.id] ?? item.label) : item.label);
let nextGroupId = 0;

// Both levels own a real fold boundary. Native intersect intentionally disables
// member folding, so it cannot provide this hierarchy by collapse metadata alone.
export const ConfigFold = defineComponent({
    name: "YibConfigFold",
    props: { label: String, nested: Boolean, expanded: Boolean },
    setup(props, { slots }) {
        const collapsed = ref(!props.expanded);
        const bodyId = `yib-config-group-${++nextGroupId}`;
        return () =>
            h(props.nested ? "div" : "section", { class: props.nested ? "yib-config-subgroup" : "yib-config-section" }, [
                h(props.nested ? "h3" : "h2", { class: "yib-config-heading" }, [
                    h(
                        "button",
                        {
                            type: "button",
                            "aria-expanded": !collapsed.value,
                            "aria-controls": bodyId,
                            onClick: () => (collapsed.value = !collapsed.value),
                        },
                        [
                            h("span", props.label),
                            h(
                                "span",
                                { class: "yib-config-toggle", "aria-hidden": true },
                                english() ? (collapsed.value ? "Expand" : "Collapse") : collapsed.value ? "展开" : "收起",
                            ),
                        ],
                    ),
                ]),
                // Do not unmount native controls when folding: drafts and menu state
                // must survive, including arrays, dynamic unions and computed fields.
                h("div", { id: bodyId, class: "yib-config-body", hidden: collapsed.value }, slots.default?.()),
            ]);
    },
});

// Existing independently configured extensions still use this public role.
// Keep their fold boundary while the core form uses the purpose-based layout.
export const ConfigSection = defineComponent({
    name: "YibConfigSection",
    inheritAttrs: false,
    props: ["schema", "modelValue", "initial", "disabled", "prefix", "extra"],
    emits: ["update:modelValue"],
    setup(props, { emit, attrs }) {
        const inner = computed(() => {
            const { role: _role, description: _description, collapse: _collapse, ...meta } = props.schema.meta;
            return { ...props.schema, meta };
        });
        return () =>
            h(
                ConfigFold,
                { ...attrs, label: props.schema.meta.description, expanded: !props.schema.meta.collapse },
                {
                    default: () =>
                        h(resolveComponent("k-schema"), {
                            schema: inner.value,
                            modelValue: props.modelValue,
                            initial: props.initial,
                            disabled: props.disabled,
                            prefix: props.prefix,
                            extra: { ...props.extra, foldable: false },
                            "onUpdate:modelValue": (value) => {
                                if (!props.disabled) emit("update:modelValue", value);
                            },
                        }),
                },
            );
    },
});

function nativeSchema(entry: ConfigEntry, inline: boolean) {
    if (english()) entry = { ...entry, schema: englishSchema(entry.schema, entry.path.join(".")) };
    if (!["object", "intersect"].includes(entry.schema.type)) return entry.schema;
    return { ...entry.schema, meta: { ...entry.schema.meta, description: inline ? undefined : entry.schema.meta.description, collapse: !inline } };
}

export const PurposeConfig = defineComponent({
    name: "YibPurposeConfig",
    inheritAttrs: false,
    props: ["schema", "modelValue", "initial", "disabled", "prefix", "extra"],
    emits: ["update:modelValue"],
    setup(props, { emit, attrs, slots }) {
        // Native controls can emit several updates before the parent echoes new
        // props. Apply each edit to the latest draft, so sibling edits compose.
        const draft = shallowRef(props.modelValue);
        watch(
            () => props.modelValue,
            (value) => (draft.value = value),
            { deep: true },
        );
        const layout = computed(() => {
            // Console payloads are { uid, refs } graphs, just like the native
            // dynamic editor's input. Resolve them before reading schema fields.
            const registry = store.schema?.["toolService.availableExtensions"];
            return createConfigLayout(props.schema, registry ? { "toolService.availableExtensions": new Schema(registry) } : {}, draft.value);
        });
        const updateEntry = (entry: ConfigEntry, value: unknown) => {
            if (props.disabled) return;
            draft.value = writeConfigEntry(draft.value, entry, value);
            emit("update:modelValue", draft.value);
        };
        const renderEntry = (entry: ConfigEntry, inline: boolean) => {
            const modelValue = readConfigEntry(draft.value, entry);
            if (entry.editor === "search-engines") {
                return h(SearchEngineSelection, {
                    key: entry.path.join("."),
                    engines: draft.value?.extra?.search?.engines,
                    modelValue,
                    disabled: props.disabled,
                    "onUpdate:modelValue": (value: string[]) => updateEntry(entry, value),
                });
            }
            return h(
                resolveComponent("k-schema"),
                {
                    key: entry.path.join("."),
                    schema: nativeSchema(entry, inline),
                    modelValue,
                    initial: readConfigEntry(props.initial, entry),
                    disabled: props.disabled,
                    prefix: `${props.prefix ?? ""}${entry.path.join(".")}.`,
                    extra: inline ? { foldable: false } : undefined,
                    "onUpdate:modelValue": (value) => updateEntry(entry, value),
                },
                {
                    title: () => [
                        h("span", { class: "prefix" }, `${props.prefix ?? ""}${entry.path.slice(0, -1).join(".")}${entry.path.length > 1 ? "." : ""}`),
                        h(
                            "span",
                            { title: entry.path.join(".") },
                            english() ? (fieldsEn[entry.path.join(".")] ?? configFieldLabel(entry.path)) : configFieldLabel(entry.path),
                        ),
                    ],
                },
            );
        };
        const renderGroup = (group: ConfigGroup) => {
            const content = () => [
                group.note ? h("p", { class: "yib-config-note" }, group.note) : null,
                ...group.entries.map((entry) => renderEntry(entry, group.fold !== false && group.entries.length === 1 && !entry.schema.meta?.role)),
            ];
            return group.fold === false
                ? h("div", { key: group.id, class: "yib-config-direct" }, content())
                : h(ConfigFold, { key: group.id, label: sectionLabel(group), nested: true }, { default: content });
        };
        return () =>
            h("div", { ...attrs, class: ["yib-config-layout", attrs.class] }, [
                slots.menu ? h("details", { class: "yib-config-actions" }, [h("summary", "配置操作"), slots.menu()]) : null,
                ...layout.value.map((category, index) =>
                    h(
                        ConfigFold,
                        { key: category.id, label: sectionLabel(category), expanded: index === 0 },
                        {
                            default: () => category.groups.map(renderGroup),
                        },
                    ),
                ),
            ]);
    },
});

export default function apply(ctx) {
    ctx.schema({ type: "array", role: "yib-model-groups", component: ModelGroups });
    ctx.schema({ type: "intersect", role: "yib-settings", component: PurposeConfig });
    for (const type of ["object", "intersect"]) ctx.schema({ type, role: "yib-section", component: ConfigSection });
}
