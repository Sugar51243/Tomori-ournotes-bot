/**
 * Sonolus 服务器 wire 类型（手写）。
 *
 * 为什么不直接 import @sonolus/core 的类型：那个包只有 `exports`（node/default 条件）而
 * 没有 `main`/`types` 字段，服务端 tsconfig 是 `moduleResolution: node`（node10 解析），
 * 拿不到它的 .d.ts。字段照 7.15.4 的 `dist/common/**` 抄，改版本时对照上游 diff。
 */

export interface Srl {
    hash?: string | null;
    url?: string | null;
}

/** 服务端内部的多语言文本（engine.json / item.json 里的形状）；**不要**直接发给客户端 */
export type LocalizationText = Record<string, string>;

/**
 * 线上文本字段。Sonolus 只接受**字符串**（规范里 `Text | (string & {})` 的 `Text` 是内置文案
 * key 的联合，也是字符串）；多语言记录是 `LocalizationText`，属于服务端内部表示。
 * 出线前必须过 `localize()`（见 text.ts），类型收紧成 string 是为了让编译器盯住每个出口。
 */
export type Text = string;

export interface Tag {
    title?: string;
    icon?: string;
}

/** 元数据文件里的 tag（title 是记录），出线前 localize 成 Tag */
export interface LocalizationTag {
    title?: LocalizationText;
    icon?: string;
}

/** GET /sonolus/info */
export interface ServerInfo {
    title: Text;
    description?: Text;
    buttons: ServerInfoButton[];
    configuration: { options: ServerOption[] };
    banner?: Srl;
}

export type ServerInfoButton =
    | { type: 'authentication' }
    | {
          type:
              | 'room'
              | 'post'
              | 'playlist'
              | 'level'
              | 'replay'
              | 'skin'
              | 'background'
              | 'effect'
              | 'particle'
              | 'engine'
              | 'user';
          title?: Text;
          icon?: string;
          badgeCount?: number;
          infoType?: string;
          itemName?: string;
      }
    | { type: 'configuration' };

/**
 * 表单里的选项（搜索条件用）。字段照 `@sonolus/core` 的 `ServerOption` 抄（规范一致），
 * 有三处特别容易写错，写错了客户端整页解析失败（首页没事是因为它的 options 是空数组）：
 *  - `query` 才是**回传的键**（提交时拼进 `?query=值`），`name` 是**显示文案**；
 *  - `required` / `def` 是必填；text 还必须有 `limit` 与 `shortcuts`；
 *  - select 的 `values` 是 `{name,title}[]` **对象数组**，不是字符串数组。
 */
export type ServerOption =
    | {
          query: string;
          name: Text;
          description?: Text;
          required: boolean;
          type: 'text';
          def: string;
          placeholder: Text;
          limit: number;
          shortcuts: Text[];
      }
    | { query: string; name: Text; description?: Text; required: boolean; type: 'toggle'; def: boolean }
    | { query: string; name: Text; description?: Text; required: boolean; type: 'slider'; def: number; min: number; max: number; step: number }
    | {
          query: string;
          name: Text;
          description?: Text;
          required: boolean;
          type: 'select';
          def: string;
          values: Array<{ name: string; title: Text }>;
      };

export interface SearchForm {
    type: string;
    title: Text;
    icon?: string;
    description?: Text;
    help?: Text;
    requireConfirmation: boolean;
    options: ServerOption[];
}

/** 列表分区（官方谱面 / 自制谱） */
export interface ItemSection<T> {
    title: Text;
    icon?: string;
    description?: Text;
    help?: Text;
    itemType: string;
    items: T[];
    search?: SearchForm;
    searchValues?: string;
}

/** GET /sonolus/{type}/info */
export interface ItemInfo<T> {
    title?: Text;
    creates?: SearchForm[];
    searches?: SearchForm[];
    quickSearchValues?: string;
    sections: ItemSection<T>[];
    banner?: Srl;
}

/** GET/POST /sonolus/{type}/list */
export interface ItemList<T> {
    title?: Text;
    pageCount: number;
    cursor?: string;
    items: T[];
    searches?: SearchForm[];
    quickSearchValues?: string;
}

/** GET /sonolus/{type}/{name} */
export interface ItemDetails<T> {
    item: T;
    description?: Text;
    actions: SearchForm[];
    hasCommunity: boolean;
    leaderboards: unknown[];
    sections: ItemSection<unknown>[];
}

export type UseItem<T> = { useDefault: true } | { useDefault: false; item: T };

export interface UserItem {
    name: string;
    title: Text;
    handle?: string;
    thumbnail?: Srl;
    banner?: Srl;
    bio?: Text;
    url?: string;
    roles?: unknown[];
}

export interface SkinItem {
    name: string;
    version: 4;
    title: Text;
    subtitle: Text;
    author: Text;
    tags: Tag[];
    description?: Text;
    thumbnail: Srl;
    data: Srl;
    texture: Srl;
}

export interface BackgroundItem {
    name: string;
    version: 2;
    title: Text;
    subtitle: Text;
    author: Text;
    tags: Tag[];
    description?: Text;
    thumbnail: Srl;
    data: Srl;
    image: Srl;
    configuration: Srl;
}

export interface EffectItem {
    name: string;
    version: 5;
    title: Text;
    subtitle: Text;
    author: Text;
    tags: Tag[];
    description?: Text;
    thumbnail: Srl;
    data: Srl;
    audio: Srl;
}

export interface ParticleItem {
    name: string;
    version: 3;
    title: Text;
    subtitle: Text;
    author: Text;
    tags: Tag[];
    description?: Text;
    thumbnail: Srl;
    data: Srl;
    texture: Srl;
}

export interface EngineItem {
    name: string;
    /**
     * ⚠️ **别动这个数字**：Sonolus 的 item 版本是**字面量**（`@sonolus/core` 的
     * `EngineItem.version: 13`），客户端只认它支持的那一版 —— 写大了不会"更兼容"，
     * 而是**整个关卡 item 解析失败**，客户端报「关卡与当前 Sonolus 版本不兼容」。
     * 换引擎不需要动它（引擎是不是新的看 `name`/`playData` 的哈希）。
     */
    version: 13;
    title: Text;
    subtitle: Text;
    author: Text;
    tags: Tag[];
    /**
     * 引擎默认使用的子 item —— 规范里这里是**完整的 item 对象**（SkinItem / BackgroundItem /
     * …），不是名字字符串。发字符串客户端会解析失败，表现是「加载引擎信息失败」
     * （关卡列表里嵌了引擎 item，所以那边也一起挂）。
     */
    skin: SkinItem;
    background: BackgroundItem;
    effect: EffectItem;
    particle: ParticleItem;
    thumbnail: Srl;
    playData: Srl;
    watchData: Srl;
    previewData: Srl;
    tutorialData: Srl;
    rom?: Srl;
    configuration: Srl;
}

export interface LevelItem {
    name: string;
    source?: string;
    version: 1;
    rating: number;
    title: Text;
    artists: Text;
    author: string;
    authorUser?: UserItem;
    tags: Tag[];
    engine: EngineItem;
    useSkin: UseItem<SkinItem>;
    useBackground: UseItem<BackgroundItem>;
    useEffect: UseItem<EffectItem>;
    useParticle: UseItem<ParticleItem>;
    cover: Srl;
    bgm: Srl;
    preview?: Srl;
    data: Srl;
}
