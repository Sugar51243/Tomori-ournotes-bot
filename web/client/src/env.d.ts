/// <reference types="vite/client" />

interface ImportMetaEnv {
    /** 上游素材站基址；见 src/config/asset.ts。构建期注入，改完要重新 build */
    readonly VITE_ASSET_BASE?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}

declare module '*.vue' {
    import type { DefineComponent } from 'vue';
    const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
    export default component;
}
