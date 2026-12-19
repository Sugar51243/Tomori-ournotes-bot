import type { NoteSkinPack, NoteSkinSprite } from '@/types/chart';

/** 皮肤图集载入后的样子：fetch→blob→createImageBitmap 得到的是 ImageBitmap（也兼容旧调用方传的 HTMLImageElement） */
export type NoteSkinImage = HTMLImageElement | ImageBitmap;

/**
 * 编辑器画布与工具栏小图标共用的「官方音符素材」绘制。
 *
 * 规则照抄 bot 的 `src/render/component/OurNotesPreview.ts`（那边是出预览图用的权威实现）：
 *  - Unity `textureRect` 是左下原点，图集 PNG 是左上原点 —— 采样前垂直翻转；
 *  - 九宫格左右边框按**音符高度的比例**缩放（h / 精灵高度），不能拿纹理像素当 CSS 像素；
 *  - 左划箭头与右划同形，绘制时水平镜像；
 *  - 宽单键叠官方中心纹样、critical 键加金色描边；
 *  - 长条中继 / 轨迹点是比普通键小的「节点」（略窄、加亮底色 + 半透明精灵）。
 */

/**
 * 演奏区固定配色：不跟页面主题走。
 * 官方皮肤（浅色渐变音符 + 半透明长条）是照着**深色舞台**调的，浅色主题里的白底会把
 * 素材冲得几乎看不见（haneoka 的谱面编辑器同样固定深色舞台）。
 * 底色与配色取自 bot 预览的采样值（PLAYFIELD_BG / NODE_BRIGHT_FILL / CRITICAL_GOLD）。
 */
export const PLAYFIELD = {
    bg: '#0B1129',
    ruler: '#111a3d',
    lane: '#141c40',
    border: '#2b3564',
    borderSubtle: '#1a2348',
    text: '#e9ebf8',
    mute: '#8b93bd',
    accent: '#ff6b9d',
    accent2: '#57c8f5',
    accent3: '#b388ff',
    ok: '#4ade80',
    warn: '#fbbf24',
    danger: '#f87171',
    critical: '#FFC94A',
    slide: '#96a5f5',
    guide: '#b388ff',
    bpm: '#E060C8',
} as const;

/** 兜底色块配色（素材不可用/关掉官方皮肤时；采样自官方精灵） */
export const NOTE_FALLBACK_FILL: Record<string, string> = {
    tap: '#b2d3e4',
    flick: '#f0c87f',
    flickLeft: '#87d7aa',
    flickRight: '#f1adbc',
    slide: '#a0b4fa',
    slideEnd: '#5d80e3',
    slideConnect: '#879ff2',
    trace: '#cec1ff',
};

/** 长条中继 / 轨迹点：画成较小的加亮节点（与 bot 预览一致） */
export const NODE_OPS = new Set([21, 60, 61, 62, 63, 105]);
const NODE_BRIGHT_FILL: Record<string, string> = {
    slideConnect: 'rgba(160, 180, 252, 0.96)',
    trace: 'rgba(214, 208, 255, 0.96)',
};

/** 解析 `#rrggbb` 并加透明度；已是 rgba()/其它写法原样返回 */
export function withAlpha(hex: string, a: number): string {
    const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/**
 * Unity 的精灵矩形是**左下原点**，图集 PNG 是左上原点 —— 采样前必须垂直翻转。
 * 不翻会采到相邻素材：tap 变黄绿渐变、滑条变灰条纹、trace/slideEnd 整块透明。
 */
export function spriteY(pack: NoteSkinPack, sp: NoteSkinSprite): number {
    return pack.atlasHeight - (sp.y + sp.height);
}

/** 九宫格横向拉伸：左右边框按高度比例缩放（bot 的 drawNineSlice 同款） */
export function drawSkinSprite(
    ctx: CanvasRenderingContext2D,
    pack: NoteSkinPack,
    img: NoteSkinImage,
    sp: NoteSkinSprite,
    x: number,
    y: number,
    w: number,
    h: number
): void {
    const { x: sx, width: sw, height: sh } = sp;
    if (sw <= 0 || sh <= 0) return;
    const sy = spriteY(pack, sp);
    const bl = Math.max(0, sp.borderLeft);
    const br = Math.max(0, sp.borderRight);
    if (bl === 0 && br === 0) {
        ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
        return;
    }
    // 边框宽度随音符高度缩放：纹理像素 → 屏幕像素的比例是 h / sh
    const scale = h / sh;
    const lw = Math.min(w / 2, bl * scale);
    const rw = Math.min(w / 2, br * scale);
    const mw = Math.max(0, w - lw - rw);
    const srcMidW = Math.max(0, sw - bl - br);
    if (bl > 0) ctx.drawImage(img, sx, sy, bl, sh, x, y, lw, h);
    if (srcMidW > 0 && mw > 0) ctx.drawImage(img, sx + bl, sy, srcMidW, sh, x + lw, y, mw, h);
    if (br > 0) ctx.drawImage(img, sx + sw - br, sy, br, sh, x + w - rw, y, rw, h);
}

/** 操作码 → 该用哪个主体精灵（划键按方向取专属素材：左绿 / 右粉 / 无方向金） */
export function bodySpriteFor(
    pack: NoteSkinPack | null | undefined,
    op: number,
    direction?: string
): string | undefined {
    const bodies = pack?.bodies;
    if (!bodies) return undefined;
    const flickBody = () =>
        direction === 'Left' ? (bodies.flickLeft ?? bodies.flick) : direction === 'Right' ? (bodies.flickRight ?? bodies.flick) : bodies.flick;
    switch (op) {
        case 1:
            return bodies.tap;
        case 20:
            return bodies.slide;
        case 21:
            return bodies.slideConnect;
        case 22:
            return bodies.slideEnd;
        case 40:
        case 41:
        case 42:
            // 滑条头尾的划键（op41/42）在游戏里就是划键，用划键素材
            return flickBody();
        case 60:
        case 61:
        case 62:
        case 63:
            return bodies.trace;
        default:
            return bodies.tap;
    }
}

/** 无皮肤时的色块兜底色 */
export function fallbackFillOf(op: number, direction?: string): string {
    switch (op) {
        case 40:
        case 41:
        case 42:
            return direction === 'Left'
                ? NOTE_FALLBACK_FILL.flickLeft
                : direction === 'Right'
                  ? NOTE_FALLBACK_FILL.flickRight
                  : NOTE_FALLBACK_FILL.flick;
        case 20:
            return NOTE_FALLBACK_FILL.slide;
        case 21:
            return NOTE_FALLBACK_FILL.slideConnect;
        case 22:
            return NOTE_FALLBACK_FILL.slideEnd;
        case 60:
        case 61:
        case 62:
        case 63:
            return NOTE_FALLBACK_FILL.trace;
        default:
            return NOTE_FALLBACK_FILL.tap;
    }
}

export function isFlickOp(op: number): boolean {
    return op === 40 || op === 41 || op === 42;
}

/**
 * 划键方向箭头（官方 _arrowAssets 按音符宽度分档；无皮肤时退化为彩色三角）。
 * 左划素材与右划同形、都朝右 —— 绘制时水平镜像。
 */
export function drawFlickArrow(
    ctx: CanvasRenderingContext2D,
    pack: NoteSkinPack | null | undefined,
    img: NoteSkinImage | null | undefined,
    cx: number,
    cy: number,
    direction: 'Normal' | 'Left' | 'Right',
    widthInLanes: number,
    noteH: number
): void {
    const candidates = pack?.arrows?.[direction] ?? [];
    const pick = candidates.find(a => widthInLanes <= a.maxWidth) ?? candidates[candidates.length - 1];
    const asp = pick ? pack?.sprites[pick.sprite] : undefined;
    if (!pack || !img || !asp || asp.width <= 0 || asp.height <= 0) {
        // 素材缺失：彩色三角（左绿 / 右红 / 无方向金）
        const color = direction === 'Left' ? '#4DDF6A' : direction === 'Right' ? '#E8556E' : '#F5C542';
        const s = noteH * 0.7;
        const dir = direction === 'Left' ? -1 : 1;
        ctx.save();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(cx + dir * s * 0.5, cy);
        ctx.lineTo(cx - dir * s * 0.5, cy - s * 0.5);
        ctx.lineTo(cx - dir * s * 0.5, cy + s * 0.5);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        return;
    }
    // 高度略大于音符；宽度按素材固有比例（素材已按宽度分档，不会过度拉伸）
    const ah = noteH * 1.3;
    const aw = (asp.width / asp.height) * ah;
    const asy = spriteY(pack, asp);
    if (direction === 'Left') {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.scale(-1, 1);
        ctx.drawImage(img, asp.x, asy, asp.width, asp.height, -aw / 2, -ah / 2, aw, ah);
        ctx.restore();
    } else {
        ctx.drawImage(img, asp.x, asy, asp.width, asp.height, cx - aw / 2, cy - ah / 2, aw, ah);
    }
}

/** 宽单键中心纹样（TapNoteAsset._centerMarkSprite） */
export function drawTapDecoration(
    ctx: CanvasRenderingContext2D,
    pack: NoteSkinPack | null | undefined,
    img: NoteSkinImage | null | undefined,
    x: number,
    y: number,
    w: number,
    h: number,
    laneW: number
): void {
    if (!pack || !img || !pack.tapDecoration) return;
    const deco = pack.sprites[pack.tapDecoration];
    if (!deco || deco.width <= 0 || deco.height <= 0) return;
    if (w <= laneW * 1.2 || h <= 0) return;
    const dh = Math.min(h * 0.62, laneW * 0.6);
    const dw = dh * (deco.width / deco.height);
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.drawImage(img, deco.x, spriteY(pack, deco), deco.width, deco.height, x + w / 2 - dw / 2, y + h / 2 - dh / 2, dw, dh);
    ctx.restore();
}

/** critical 键的金色描边 + 辉光 */
export function drawCriticalGlow(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
    ctx.save();
    ctx.shadowColor = 'rgba(255, 201, 74, 0.9)';
    ctx.shadowBlur = 10;
    ctx.strokeStyle = PLAYFIELD.critical;
    ctx.lineWidth = 2;
    roundRectPath(ctx, x - 1.5, y - 1.5, w + 3, h + 3, Math.min(5, h / 2));
    ctx.stroke();
    ctx.restore();
}

export function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    const rr = Math.max(0, Math.min(r, h / 2, w / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
}

/** 长条中继 / 轨迹点的节点画法（略小 + 加亮底色 + 半透明官方精灵） */
export function drawNodeNote(
    ctx: CanvasRenderingContext2D,
    pack: NoteSkinPack | null | undefined,
    img: NoteSkinImage | null | undefined,
    op: number,
    direction: string | undefined,
    x: number,
    y: number,
    w: number,
    h: number,
    laneW: number,
    useSkin: boolean
): void {
    // 与 bot 预览同比例：节点高 = 普通键高 × 0.7/0.86，宽 = 实际宽度 × 0.85（不低于 0.6 轨）
    const nh = h * (0.7 / 0.86);
    const nw = Math.max(laneW * 0.6, w * 0.85);
    const nx = x + (w - nw) / 2;
    const ny = y + (h - nh) / 2;
    const isConnect = op === 21;
    ctx.save();
    ctx.shadowColor = isConnect ? 'rgba(160, 190, 255, 0.7)' : 'rgba(190, 180, 255, 0.75)';
    ctx.shadowBlur = 4;
    ctx.fillStyle = isConnect ? NODE_BRIGHT_FILL.slideConnect : NODE_BRIGHT_FILL.trace;
    roundRectPath(ctx, nx, ny, nw, nh, 3);
    ctx.fill();
    ctx.restore();
    if (useSkin && pack && img) {
        const name = bodySpriteFor(pack, op, direction);
        const sp = name ? pack.sprites[name] : undefined;
        if (sp) {
            ctx.save();
            ctx.globalAlpha = 0.55;
            drawSkinSprite(ctx, pack, img, sp, nx, ny, nw, nh);
            ctx.restore();
        }
    }
}

/**
 * 工具栏 / 指南里的小号音符示意图（32×20 左右的画布）。
 * 有官方皮肤就按精灵画，没有就退回色块 + 箭头。
 */
export function drawBrushIcon(
    ctx: CanvasRenderingContext2D,
    op: number,
    pack: NoteSkinPack | null | undefined,
    img: NoteSkinImage | null | undefined,
    w: number,
    h: number
): void {
    ctx.clearRect(0, 0, w, h);
    const padX = 2;
    const bw = w - padX * 2;
    const bh = Math.min(h - 6, Math.max(8, h * 0.52));
    const x = padX;
    const y = (h - bh) / 2;

    // 路径点（Combo）画菱形；辅助点画虚框
    if (op === 120 || op === 121) {
        const cx = w / 2;
        const cy = h / 2;
        const r = Math.min(w, h) * 0.28;
        ctx.fillStyle = op === 120 ? 'rgba(251, 191, 36, 0.9)' : 'rgba(139, 147, 189, 0.8)';
        ctx.beginPath();
        ctx.moveTo(cx, cy - r);
        ctx.lineTo(cx + r, cy);
        ctx.lineTo(cx, cy + r);
        ctx.lineTo(cx - r, cy);
        ctx.closePath();
        ctx.fill();
        return;
    }
    if (op === 122 || op === 80 || op === 82) {
        ctx.save();
        ctx.setLineDash([3, 2]);
        ctx.strokeStyle = 'rgba(180, 188, 220, 0.9)';
        ctx.fillStyle = 'rgba(139, 147, 189, 0.3)';
        ctx.lineWidth = 1;
        roundRectPath(ctx, x, y, bw, bh, 3);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        return;
    }

    const useSkin = !!pack && !!img;
    if (useSkin) {
        const name = bodySpriteFor(pack, op, 'Normal');
        const sp = name ? pack.sprites[name] : undefined;
        if (sp) drawSkinSprite(ctx, pack, img, sp, x, y, bw, bh);
        else {
            ctx.fillStyle = fallbackFillOf(op);
            roundRectPath(ctx, x, y, bw, bh, 3);
            ctx.fill();
        }
        if (isFlickOp(op)) drawFlickArrow(ctx, pack, img, w / 2, h / 2, 'Normal', 1, bh);
    } else {
        ctx.fillStyle = fallbackFillOf(op);
        roundRectPath(ctx, x, y, bw, bh, 3);
        ctx.fill();
        if (isFlickOp(op)) drawFlickArrow(ctx, null, null, w / 2, h / 2, 'Normal', 1, bh);
    }
}
