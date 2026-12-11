/**
 * `ournotes-player` 的接口声明 —— 我们只用到其中一部分，所以按需声明而不是引它的类型包。
 * 播放器是运行时动态 `import()` 进来的，这些声明只是给调用方一个约束。
 */

/** 游戏的 Live 选项（音符速度、各类不透明度…），播放器给出完整元数据 */
export interface LiveOptionItem {
    name: string;
    type: 'float' | 'int' | 'bool' | 'enum';
    group: string;
    section: string;
    apply: string;
    default: number | boolean;
    value: number | boolean;
    range: [number, number] | null;
    values: Array<number | boolean> | null;
    offered: boolean;
    hidden: boolean;
    mute: string | null;
}

/**
 * 谱面资源包。内容寻址，可同步读。
 * `list` 很重要：清单里的路径带内容哈希（`lane_base-d14cea1c.png`），
 * 而且不同曲目的包内容不一样，所以经常要按前缀列出候选再挑。
 */
export interface AssetStoreLike {
    has(path: string): boolean;
    bytes(path: string): Uint8Array;
    list(prefix?: string): string[];
}

/** DOM 无关的谱面会话 */
export interface SessionLike {
    positionMs(): number;
    readonly assets?: AssetStoreLike;
}

export interface PlayerLike {
    play(): Promise<void>;
    pause(): Promise<void>;
    seek(ms: number): Promise<number>;
    dispose(): Promise<void>;
    readonly duration: number;
    readonly paused: boolean;
    readonly ended: boolean;
    currentTime: number;
    speed: number;
    music: boolean;
    se: boolean;
    /** 会话；加载完成后可用 */
    readonly session: SessionLike | null;
    optionItems(): LiveOptionItem[];
    setSettings(values: Record<string, number | boolean>, options?: { reset?: boolean }): Promise<string[]>;
}
