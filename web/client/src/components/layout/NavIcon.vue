<script setup lang="ts">
/**
 * 内联 SVG 图标。刻意不引图标库 —— 需要的就这十来个,
 * 引一个包(几百 KB)只为了几个路径不值当。
 * 路径统一用 24x24 视口、2px 描边风格, 视觉上才是一套。
 */
const PATHS: Record<string, string> = {
    home: 'M3 10.5 12 3l9 7.5M5.5 9.5V20h13V9.5M9.5 20v-5.5h5V20',
    user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4.5 20a7.5 7.5 0 0 1 15 0',
    game: 'M8 8h8a5 5 0 0 1 0 10h-1.5l-1.5-2h-2l-1.5 2H8a5 5 0 0 1 0-10ZM9.5 11v2M8.5 12h2M15 11.5h.01M17 13.5h.01',
    community: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM2.5 20a6.5 6.5 0 0 1 13 0M17 11.5a3 3 0 1 0-2-5.2M18 20a6 6 0 0 0-2.5-4.9',
    shield: 'M12 3 5 6v6c0 4.2 2.9 7.6 7 9 4.1-1.4 7-4.8 7-9V6l-7-3ZM9.5 12l2 2 3.5-4',
    menu: 'M4 7h16M4 12h16M4 17h16',
    close: 'M6 6l12 12M18 6 6 18',
    sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
    moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z',
    chevron: 'm9 6 6 6-6 6',
    down: 'm6 9 6 6 6-6',
    search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM16.5 16.5 21 21',
    refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v4h-4',
    send: 'M4 12l16-8-6 16-2.5-6.5L4 12Z',
    heart: 'M12 20S3.5 14.6 3.5 9.2A4.7 4.7 0 0 1 12 6.3a4.7 4.7 0 0 1 8.5 2.9C20.5 14.6 12 20 12 20Z',
    trash: 'M4 7h16M9 7V5h6v2M6.5 7l1 13h9l1-13',
    edit: 'M4 20h4L19 9l-4-4L4 16v4ZM14 6l4 4',
    plus: 'M12 5v14M5 12h14',
    external: 'M14 4h6v6M20 4l-8.5 8.5M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
    warning: 'M12 4 2.5 20h19L12 4ZM12 10v4M12 17.5h.01',
    check: 'm5 13 4 4L19 7',
    info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 11v5M12 8h.01',
    pin: 'M9 4h6l-1 6 3.5 3.5H12V20l-1 1v-7.5H5.5L9 10 8 4Z',
    lock: 'M7 10V7.5a5 5 0 0 1 10 0V10M5.5 10h13v10h-13z',
    chart: 'M4 19h16M7 16V9M12 16V5M17 16v-4',
    note: 'M3 18h18M7 14V7M12 14V4M17 14V9',
    clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM12 7v5.2l3.2 2',
    logout: 'M15 4h3.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H15M11 8l-4 4 4 4M7 12h9',
    image: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13ZM4 16l4.5-4.5 4 4L16 12l4 4M9.5 9.5h.01',
    video: 'M4 6.5A1.5 1.5 0 0 1 5.5 5h8A1.5 1.5 0 0 1 15 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 17.5v-11ZM15 10.5 20 8v8l-5-2.5',
    bell: 'M12 3a5.5 5.5 0 0 0-5.5 5.5c0 3.2-.7 5.2-1.4 6.4-.4.6.1 1.6.9 1.6h12c.8 0 1.3-1 .9-1.6-.7-1.2-1.4-3.2-1.4-6.4A5.5 5.5 0 0 0 12 3ZM9.5 19.5a2.5 2.5 0 0 0 5 0',
};

defineProps<{ name: string; size?: number }>();
</script>

<template>
    <svg
        :width="size ?? 18"
        :height="size ?? 18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
    >
        <path :d="PATHS[name] ?? PATHS.info" />
    </svg>
</template>
