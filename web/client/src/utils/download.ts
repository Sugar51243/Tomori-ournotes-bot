/**
 * 把一段文本存成文件（谱面 JSON、账号包导出……）。
 * 以前三处各写了一份 blob 下载，其中一份忘了 appendChild —— Safari 上点了没反应。
 */
export function downloadText(text: string, filename: string, mime = 'application/json'): void {
    const blob = new Blob([text], { type: mime });
    downloadBlob(blob, filename);
}

export function downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a); // Safari：不挂进文档点不动
    a.click();
    a.remove();
    // 立刻 revoke 会让部分浏览器来不及下载，留一拍
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * 写剪贴板：优先 Clipboard API，不可用（非 https / 没权限）时退化成 `prompt` 让人手抄。
 * 返回是否成功（调用方可以据此提示"已复制"）。
 */
export async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        // 剪贴板不可用时的兜底：至少让人能选中复制
        window.prompt('复制下面的内容：', text);
        return false;
    }
}
