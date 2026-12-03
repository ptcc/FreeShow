<script lang="ts">
    import Title from "../../../components/input/Title.svelte"
    import MaterialDropdown from "../../../components/inputs/MaterialDropdown.svelte"
    import MaterialNumberInput from "../../../components/inputs/MaterialNumberInput.svelte"
    import MaterialToggleSwitch from "../../../components/inputs/MaterialToggleSwitch.svelte"
    import { ai } from "../../../stores"
    import { translateText } from "../../../utils/language"

    $: settings = $ai.lyrics || {}

    function updateValue(key: string, value: any) {
        ai.update((a) => {
            if (!a.lyrics) a.lyrics = {}
            a.lyrics[key] = value
            return a
        })
    }

    const modeOptions = [
        { value: "off", label: translateText("ai.lyrics_off") },
        { value: "next", label: translateText("ai.lyrics_next") },
        { value: "smart", label: translateText("ai.lyrics_smart") }
    ]

    const ambiguityOptions = [
        { value: "highlight", label: translateText("ai.lyrics_highlight") },
        { value: "popup", label: translateText("ai.lyrics_popup") }
    ]
</script>

<Title label="ai.lyrics" icon="music" />

<MaterialDropdown label="ai.lyrics_follow" options={modeOptions} value={settings.mode || "off"} on:change={(e) => updateValue("mode", e.detail)} />

{#if settings.mode && settings.mode !== "off"}
    <MaterialNumberInput label="ai.lyrics_words_before_end" value={settings.wordsBeforeEnd ?? 2} defaultValue={2} min={0} max={6} on:change={(e) => updateValue("wordsBeforeEnd", e.detail)} />

    {#if settings.mode === "smart"}
        <MaterialDropdown label="ai.lyrics_ambiguity" options={ambiguityOptions} value={settings.ambiguity || "highlight"} on:change={(e) => updateValue("ambiguity", e.detail)} />
        <MaterialToggleSwitch label="ai.lyrics_resolve_listening" checked={settings.resolveByListening !== false} defaultValue={true} on:change={(e) => updateValue("resolveByListening", e.detail)} />
    {/if}
{/if}
