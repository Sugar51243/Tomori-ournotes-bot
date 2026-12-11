import { localize } from './text';
import type { LocalizationText } from './types';

/**
 * 静态 UI 文案（服务器标题、按钮、搜索表单、分区名）。
 *
 * 覆盖规范列出的全部 locale（`el/en/es/fr/id/it/ja/ko/ru/tr/zhs/zht`，见
 * custom-server-specs/query-parameters/localization）；缺哪个 key 就由 localize()
 * 回退到 en，所以补语言只要往表里加一行，不用动调用方。
 *
 * 注意：谱面 item 里的 tag（Easy/Expert/Official…）不在这里 —— 列表筛选用的是英文标签
 * （见 index.ts 的 matches()），本地化它会把筛选逻辑一起改掉。
 */
const UI = {
    levels: {
        en: 'Levels',
        zhs: '谱面',
        zht: '譜面',
        ja: '譜面',
        ko: '채보',
        es: 'Partituras',
        fr: 'Partitions',
        ru: 'Схемы',
        id: 'Level',
        it: 'Livelli',
        tr: 'Seviyeler',
        el: 'Επίπεδα',
    },
    /**
     * 官方谱面 / 自制谱面两个独立入口的标题。
     *
     * 客户端点带 `infoType` 的按钮时会请求 `GET /sonolus/levels/info?type=<infoType>`，
     * 我们据此只回对应的那个分区（见 index.ts 的 infoTypeOf）。
     */
    officialLevels: {
        en: 'Official charts',
        zhs: '官方谱面',
        zht: '官方譜面',
        ja: '公式譜面',
        ko: '공식 채보',
        es: 'Partituras oficiales',
        fr: 'Partitions officielles',
        ru: 'Официальные схемы',
        id: 'Chart resmi',
        it: 'Livelli ufficiali',
        tr: 'Resmî seviyeler',
        el: 'Επίσημα επίπεδα',
    },
    customLevels: {
        en: 'Community charts',
        zhs: '社区自制谱',
        zht: '社群自製譜',
        ja: '有志の自作譜面',
        ko: '커뮤니티 채보',
        es: 'Partituras de la comunidad',
        fr: 'Partitions de la communauté',
        ru: 'Схемы сообщества',
        id: 'Chart komunitas',
        it: 'Livelli della community',
        tr: 'Topluluk seviyeleri',
        el: 'Κοινοτικά επίπεδα',
    },
    engine: {
        en: 'Engine',
        zhs: '引擎',
        zht: '引擎',
        ja: 'エンジン',
        ko: '엔진',
        es: 'Motor',
        fr: 'Moteur',
        ru: 'Движок',
        id: 'Mesin',
        it: 'Motore',
        tr: 'Motor',
        el: 'Μηχανή',
    },
    engines: {
        en: 'Engines',
        zhs: '引擎',
        zht: '引擎',
        ja: 'エンジン',
        ko: '엔진',
        es: 'Motores',
        fr: 'Moteurs',
        ru: 'Движки',
        id: 'Mesin',
        it: 'Motori',
        tr: 'Motorlar',
        el: 'Μηχανές',
    },
    official: {
        en: 'Official',
        zhs: '官方谱面',
        zht: '官方譜面',
        ja: '公式',
        ko: '공식',
        es: 'Oficiales',
        fr: 'Officielles',
        ru: 'Официальные',
        id: 'Resmi',
        it: 'Ufficiali',
        tr: 'Resmî',
        el: 'Επίσημα',
    },
    custom: {
        en: 'Custom',
        zhs: '自制谱',
        zht: '自製譜',
        ja: '自作',
        ko: '자작',
        es: 'Personalizadas',
        fr: 'Personnalisées',
        ru: 'Пользовательские',
        id: 'Komunitas',
        it: 'Personalizzati',
        tr: 'Topluluk',
        el: 'Κοινοτικά',
    },
    search: {
        en: 'Search',
        zhs: '搜索',
        zht: '搜尋',
        ja: '検索',
        ko: '검색',
        es: 'Buscar',
        fr: 'Rechercher',
        ru: 'Поиск',
        id: 'Cari',
        it: 'Cerca',
        tr: 'Ara',
        el: 'Αναζήτηση',
    },
    advanced: {
        en: 'Advanced',
        zhs: '高级搜索',
        zht: '進階搜尋',
        ja: '詳細検索',
        ko: '고급 검색',
        es: 'Avanzada',
        fr: 'Avancée',
        ru: 'Расширенный',
        id: 'Lanjutan',
        it: 'Avanzata',
        tr: 'Gelişmiş',
        el: 'Σύνθετη',
    },
    keywords: {
        en: 'Title / artist',
        zhs: '曲名 / 作者',
        zht: '曲名 / 作者',
        ja: '曲名 / アーティスト',
        ko: '곡명 / 아티스트',
        es: 'Título / artista',
        fr: 'Titre / artiste',
        ru: 'Название / исполнитель',
        id: 'Judul / artis',
        it: 'Titolo / artista',
        tr: 'Şarkı / sanatçı',
        el: 'Τίτλος / καλλιτέχνης',
    },
    category: {
        en: 'Category',
        zhs: '分类',
        zht: '分類',
        ja: 'カテゴリ',
        ko: '분류',
        es: 'Categoría',
        fr: 'Catégorie',
        ru: 'Категория',
        id: 'Kategori',
        it: 'Categoria',
        tr: 'Kategori',
        el: 'Κατηγορία',
    },
    difficulty: {
        en: 'Difficulty',
        zhs: '难度',
        zht: '難度',
        ja: '難易度',
        ko: '난이도',
        es: 'Dificultad',
        fr: 'Difficulté',
        ru: 'Сложность',
        id: 'Kesulitan',
        it: 'Difficoltà',
        tr: 'Zorluk',
        el: 'Δυσκολία',
    },
    skins: {
        en: 'Note skins',
        zhs: '音符皮肤',
        zht: '音符皮膚',
        ja: 'スキン',
        ko: '스킨',
        es: 'Aspectos',
        fr: 'Apparences',
        ru: 'Скины',
        id: 'Skin',
        it: 'Skin',
        tr: 'Skinler',
        el: 'Στυλ',
    },
    backgrounds: {
        en: 'Backgrounds',
        zhs: '背景',
        zht: '背景',
        ja: '背景',
        ko: '배경',
        es: 'Fondos',
        fr: 'Arrière-plans',
        ru: 'Фоны',
        id: 'Latar',
        it: 'Sfondi',
        tr: 'Arka planlar',
        el: 'Φόντα',
    },
    effects: {
        en: 'Hit sounds',
        zhs: '打击音效',
        zht: '打擊音效',
        ja: 'エフェクト',
        ko: '효과음',
        es: 'Efectos',
        fr: 'Effets',
        ru: 'Эффекты',
        id: 'Efek',
        it: 'Effetti',
        tr: 'Efektler',
        el: 'Ηχητικά εφέ',
    },
    all: {
        en: 'All',
        zhs: '全部',
        zht: '全部',
        ja: 'すべて',
        ko: '전체',
        es: 'Todo',
        fr: 'Tout',
        ru: 'Все',
        id: 'Semua',
        it: 'Tutti',
        tr: 'Tümü',
        el: 'Όλα',
    },
    /// 商店/皮肤等默认资源的分类名，与 kind 同名（skins/backgrounds/…），客户端本来就按英文分类展示
    serverTitle: {
        en: 'Tomori OUR NOTES',
        zhs: 'Tomori 偷摸零 · OUR NOTES',
        zht: 'Tomori 偷摸零 · OUR NOTES',
        ja: 'Tomori 偷摸零 · OUR NOTES',
        ko: 'Tomori 偷摸零 · OUR NOTES',
    },
    serverDescription: {
        en: 'Official charts and community custom charts for the Our Notes engine.',
        zhs: '官方谱面与自制谱（Our Notes 引擎）',
        zht: '官方譜面與自製譜（Our Notes 引擎）',
        ja: 'Our Notes エンジンの公式譜面と有志による自作譜面',
        ko: 'Our Notes 엔진의 공식 채보와 커뮤니티 자작 채보',
        es: 'Partituras oficiales y personalizadas de la comunidad para el motor Our Notes.',
        fr: 'Partitions officielles et personnalisées de la communauté pour le moteur Our Notes.',
        ru: 'Официальные схемы и схемы сообщества для движка Our Notes.',
        id: 'Chart resmi dan buatan komunitas untuk mesin Our Notes.',
        it: 'Livelli ufficiali e della community per il motore Our Notes.',
        tr: 'Our Notes motoru için resmî ve topluluk yapımı seviyeler.',
        el: 'Επίσημα και κοινοτικά επίπεδα για τη μηχανή Our Notes.',
    },
} satisfies Record<string, LocalizationText>;

export type UiKey = keyof typeof UI;

/** 取一条 UI 文案（按请求的 locale，缺则回退 en） */
export function ui(key: UiKey, locale: string): string {
    return localize(UI[key], locale);
}

/** 需要随语言变的少量自身文案（品牌名只有中文界面才改写法） */
export function serverTitle(locale: string): string {
    return localize(UI.serverTitle, locale);
}

export function serverDescription(locale: string): string {
    return localize(UI.serverDescription, locale);
}
