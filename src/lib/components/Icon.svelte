<script lang="ts">
  import { ICONS, type IconName } from "../icons";

  const EXTRA_ICONS = {
    lock: [
      "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z",
      "M7 11V7a5 5 0 0 1 10 0v4",
    ],
    unlock: [
      "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z",
      "M7 11V7a5 5 0 0 1 9.9-1",
    ],
    "external-link": [
      "M15 3h6v6",
      "M10 14 21 3",
      "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
    ],
    sliders: [
      "M4 21v-7",
      "M4 10V3",
      "M12 21v-9",
      "M12 8V3",
      "M20 21v-5",
      "M20 12V3",
      "M2 14h4",
      "M10 8h4",
      "M18 16h4",
    ],
    shield: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"],
    "activity-log": ["M4 6h16", "M4 12h10", "M4 18h14", "M18 12l2 2 4-4"],
  } as const;

  type ExtraIconName = keyof typeof EXTRA_ICONS;

  interface Props {
    name: IconName | ExtraIconName;
    size?: number;
    stroke?: number;
    class?: string;
  }
  let { name, size = 16, stroke = 1.75, class: extra = "" }: Props = $props();
  let paths = $derived(
    (EXTRA_ICONS as Record<string, readonly string[]>)[name] ?? ICONS[name as IconName],
  );
</script>

<svg
  class={`icon ${extra}`}
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={stroke}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  focusable="false"
>
  {#each paths as d, index (index)}
    <path {d} />
  {/each}
</svg>
