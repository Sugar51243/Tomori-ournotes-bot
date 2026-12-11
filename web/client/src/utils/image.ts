/**
 * 图片与视频的前处理。压缩一律在**浏览器端**做 ——
 * 用户随手拍的图可能有 5MB, 直接传上去既慢又占服务器空间, 而多数场景根本用不到那么大。
 * 视频没有可用的浏览器内转码, 只做格式与大小把关(见 assertVideoFile), 原样上传。
 */

const MAX_INPUT_BYTES = 12 * 1024 * 1024;

export class ImageError extends Error {}

/**
 * 把用户选的文件读成方形头像的 data URL。
 * 居中裁剪成正方形(cover), 避免头像被拉变形。
 */
export function fileToAvatarDataUrl(file: File, size = 256): Promise<string> {
    return fileToSquareDataUrl(file, size);
}

/** 自制谱封面。Sonolus 的谱面封面本来就是方的, 同一套裁剪逻辑, 只是尺寸更大 */
export function fileToCoverDataUrl(file: File, size = 512): Promise<string> {
    return fileToSquareDataUrl(file, size);
}

/**
 * 居中裁剪成正方形(cover: 短边铺满, 长边裁掉)再压成 webp —— 头像与谱面封面共用。
 */
export async function fileToSquareDataUrl(file: File, size: number): Promise<string> {
    return toWebpDataUrl(file, bitmap => {
        // cover: 短边铺满, 长边居中裁掉
        const scale = Math.max(size / bitmap.width, size / bitmap.height);
        const w = bitmap.width * scale;
        const h = bitmap.height * scale;
        return { width: size, height: size, dx: (size - w) / 2, dy: (size - h) / 2, dw: w, dh: h };
    });
}

/**
 * 论坛帖子/评论里的图片: **保持比例**, 最长边压到 maxDim(默认 1920) ——
 * 帖子里的图不该被裁成方的, 但也要挡住手机直出的大图。
 * GIF 例外: canvas 会把动图压成第一帧, 所以原样读成 data URL(体积由服务端的 8MB 上限兜底)。
 */
export function fileToMediaDataUrl(file: File, maxDim = 1920): Promise<string> {
    if (file.type === 'image/gif') return readAsDataUrl(file);
    return toWebpDataUrl(file, bitmap => {
        const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        return { width, height, dx: 0, dy: 0, dw: width, dh: height };
    });
}

/** 论坛视频: 只收 mp4/webm, 大小与服务端同口径(服务端 WEB_FORUM_VIDEO_MAX_MB 可调, 超了还会再拦一次) */
export const VIDEO_MAX_BYTES = 100 * 1024 * 1024;

export function assertVideoFile(file: File): void {
    const okType = file.type === 'video/mp4' || file.type === 'video/webm';
    // 有些浏览器给 .webm 的文件类型是空的, 按扩展名再放一次
    const okExt = /\.(mp4|webm)$/i.test(file.name);
    if (!okType && !okExt) throw new ImageError('视频只支持 mp4 / webm 格式');
    if (file.size > VIDEO_MAX_BYTES) throw new ImageError('视频不能超过 100MB，请压缩或剪短一些');
}

/** 读成 data URL(原样, 不做任何处理) */
function readAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new ImageError('这个文件无法读取，换一个试试'));
        reader.readAsDataURL(file);
    });
}

/** 摆位: 画布尺寸 + drawImage 的落点(裁剪类用它实现 cover, 缩放类直接铺满) */
interface Layout {
    width: number;
    height: number;
    dx: number;
    dy: number;
    dw: number;
    dh: number;
}

/** 把图片画进 canvas 再压成 webp 的公共部分; layout 负责尺寸与摆位 */
async function toWebpDataUrl(file: File, layout: (bitmap: ImageBitmap) => Layout): Promise<string> {
    if (!file.type.startsWith('image/')) throw new ImageError('请选择图片文件');
    if (file.size > MAX_INPUT_BYTES) throw new ImageError('图片太大了，请选择 12MB 以内的图');

    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(file);
    } catch {
        throw new ImageError('这张图片无法读取，换一张试试');
    }

    try {
        const box = layout(bitmap);
        const canvas = document.createElement('canvas');
        canvas.width = box.width;
        canvas.height = box.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new ImageError('浏览器不支持图片处理');
        ctx.drawImage(bitmap, box.dx, box.dy, box.dw, box.dh);

        // WebP 又小又支持透明; 浏览器不支持时退回 PNG
        const webp = canvas.toDataURL('image/webp', 0.9);
        return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/png');
    } finally {
        bitmap.close?.();
    }
}
