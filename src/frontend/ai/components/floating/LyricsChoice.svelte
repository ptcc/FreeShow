<script lang="ts">
    import { fly } from "svelte/transition"
    import Icon from "../../../components/helpers/Icon.svelte"
    import MaterialButton from "../../../components/inputs/MaterialButton.svelte"
    import { ai, aiLyricsCandidates } from "../../../stores"
    import { translateText } from "../../../utils/language"
    import { LyricsFollower } from "../../lyrics/LyricsFollower"
    import AiRing from "./AiRing.svelte"

    // non-modal: the operator can keep working (or just ignore it, the singers will resolve it)
    $: candidates = $ai.lyrics?.ambiguity === "popup" ? $aiLyricsCandidates : null
</script>

{#if candidates}
    <div class="choice-wrap" transition:fly={{ y: 20, duration: 200 }}>
        <AiRing opacity={0.85} borderRadius="12px">
            <div class="choice">
                <div class="title">
                    <Icon id="music" white />
                    <p>{translateText("ai.lyrics_choose")}</p>
                    <MaterialButton icon="close" title="actions.close" on:click={() => aiLyricsCandidates.set(null)} />
                </div>

                {#each candidates.labels as option, i}
                    <MaterialButton style="justify-content: start;width: 100%;" on:click={() => LyricsFollower.choose(option.index)}>
                        <span class="number">{i + 1}</span>
                        <span class="name">{option.name}</span>
                        <span class="text">{option.text}</span>
                    </MaterialButton>
                {/each}
            </div>
        </AiRing>
    </div>
{/if}

<style>
    .choice-wrap {
        position: fixed;
        right: 45px;
        bottom: calc(45px + 62px + 15px);
        z-index: 4998;
        width: 360px;
        max-width: 60vw;

        filter: drop-shadow(0 8px 25px rgba(0, 0, 0, 0.5));
    }

    .choice {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 8px;
    }

    .title {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 0 4px 4px 8px;
    }
    .title p {
        flex: 1;
        font-weight: bold;
    }

    .number {
        display: flex;
        align-items: center;
        justify-content: center;
        min-width: 1.6em;
        height: 1.6em;
        border-radius: 50%;
        background-color: var(--secondary);
        color: var(--secondary-text);
        font-weight: bold;
    }
    .name {
        font-weight: bold;
        white-space: nowrap;
    }
    .text {
        opacity: 0.7;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
</style>
