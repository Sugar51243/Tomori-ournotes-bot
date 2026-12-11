/**
 * 编辑框里「正文串 ⇄ DOM」的那套转换（纯逻辑，与 Vue 无关，好单独测）。
 *
 * 只认上传按钮产出的两种媒体写法：`![alt](url)` 与 `<video src="…" controls></video>`。
 * 别的 Markdown 一律当普通文字原样留着 —— 这个编辑框**不做所见即所得**，
 * 加粗、列表这些仍旧按 Markdown 源码显示，只有媒体值得变成预览块。
 *
 * 进出都是同一串正文，所以服务端的媒体清理（扫正文里的文件名）与渲染侧的
 * embedBareMedia 都不用跟着改。
 */

export interface MediaPiece {
    kind: 'image' | 'video';
    src: string;
    alt: string;
}

/** 找 `from` 之后最先出现的媒体（图或视频，谁在前算谁）；找不到返回 null */
export function findNextMedia(source: string, from: number): { at: number; len: number; piece: MediaPiece } | null {
    // 每次现建正则：全局正则的 lastIndex 会串味，是这类解析最容易踩的坑
    const image = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
    const video = /<video\b[^>]*\bsrc="([^"]+)"[^>]*>\s*<\/video>/gi;
    image.lastIndex = from;
    video.lastIndex = from;
    const img = image.exec(source);
    const vid = video.exec(source);
    if (!img && !vid) return null;
    if (img && (!vid || img.index <= vid.index)) {
        return { at: img.index, len: img[0].length, piece: { kind: 'image', src: img[2], alt: img[1] } };
    }
    return { at: vid!.index, len: vid![0].length, piece: { kind: 'video', src: vid![1], alt: '' } };
}

export function mediaText(piece: MediaPiece): string {
    return piece.kind === 'image' ? `![${piece.alt}](${piece.src})` : `<video src="${piece.src}" controls></video>`;
}

/**
 * 把媒体片段塞进输出流，并保证它**独占一行**。
 *
 * 这不是排版洁癖：视频必须独占一行才会被 embedBareMedia 换成播放器，
 * 图片也得自成一段 —— 紧贴文字会被 Markdown 当成同一段吞掉。
 * 原来那版是插入时往两端补空行（useSnippetInsert），这里改成序列化时统一兜住，
 * 于是「手打的媒体」和「上传的媒体」规矩一致。
 */
export function pushMedia(out: string[], piece: MediaPiece): void {
    const tail = out[out.length - 1] ?? '';
    if (tail === '') out.pop();
    else if (tail.endsWith('\n\n')) { /* 已经是空行开头，正好 */ }
    else if (tail.endsWith('\n')) out[out.length - 1] = `${tail}\n`;
    else out[out.length - 1] = `${tail}\n\n`;
    out.push(mediaText(piece), '\n\n');
}

/** 造一个媒体块：contenteditable=false 让浏览器把它当成一个整体，光标只能绕过、退格整块删 */
export function mediaElement(piece: MediaPiece): HTMLElement {
    const box = document.createElement('span');
    box.className = 'md-media';
    box.contentEditable = 'false';
    box.dataset.kind = piece.kind;
    box.dataset.src = piece.src;
    box.dataset.alt = piece.alt;
    if (piece.kind === 'image') {
        const img = document.createElement('img');
        img.src = piece.src;
        img.alt = piece.alt;
        img.loading = 'lazy';
        box.appendChild(img);
    } else {
        const video = document.createElement('video');
        video.src = piece.src;
        video.controls = true;
        video.preload = 'metadata';
        box.appendChild(video);
    }
    return box;
}

export function pieceOf(el: HTMLElement): MediaPiece | null {
    const kind = el.dataset.kind;
    if ((kind !== 'image' && kind !== 'video') || !el.dataset.src) return null;
    return { kind, src: el.dataset.src, alt: el.dataset.alt ?? '' };
}

function walk(node: Node, out: string[]): void {
    for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
            out.push(child.nodeValue ?? '');
            continue;
        }
        if (!(child instanceof HTMLElement)) continue;
        const tag = child.tagName;
        if (tag === 'BR') {
            out.push('\n');
            continue;
        }
        const piece = pieceOf(child);
        if (piece) {
            pushMedia(out, piece);
            continue;
        }
        walk(child, out);
        // 浏览器在 contenteditable 里按回车有时会造出 div；当段落处理，别把两行粘成一行
        if (tag === 'DIV' || tag === 'P') out.push('\n');
    }
}

/**
 * DOM → 正文串。
 *
 * 末尾这三步是**幂等**的关键，缺一不可：
 * 1. `\r\n` → `\n`：Windows 上粘进来的正文带 `\r`，留着的话每存一次就多一批。
 * 2. 连续 3 个以上换行压成 2 个。pushMedia 保证媒体前有空行，而媒体后面的文本
 *    自己也往往以空行开头，两边一叠加就是 2~6 个换行；**不压的话每保存一次就多长一截**
 *    （实测：反复编辑同一篇会一路膨胀）。Markdown 里 3 个换行与 2 个渲染结果相同，
 *    所以压掉不丢信息，换来的是"再保存一次也不会变"。
 * 3. 去掉尾巴上的空行（媒体块总会多补一个）。
 */
export function serialize(root: HTMLElement): string {
    const out: string[] = [];
    walk(root, out);
    return out
        .join('')
        .replace(/\r\n?/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\n+$/, '');
}

/** 正文串 → 节点（媒体变块，其余仍是文本） */
export function buildNodes(source: string): Node[] {
    const nodes: Node[] = [];
    let pos = 0;
    for (;;) {
        const hit = findNextMedia(source, pos);
        if (!hit) break;
        if (hit.at > pos) nodes.push(document.createTextNode(source.slice(pos, hit.at)));
        nodes.push(mediaElement(hit.piece));
        pos = hit.at + hit.len;
    }
    if (pos < source.length) nodes.push(document.createTextNode(source.slice(pos)));
    return nodes;
}
