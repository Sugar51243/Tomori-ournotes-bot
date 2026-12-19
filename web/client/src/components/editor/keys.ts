/**
 * 快捷键的**唯一数据源**：帮助面板直接由它渲染，
 * 处理函数（ChartEditorView.onKey）也照着这张表来 —— 文档和实现对不上就会立刻发现。
 */
export interface KeyHint {
    group: '工具' | '画笔' | '编辑' | '视图' | '文件';
    /** 显示用的按键组合 */
    keys: string;
    desc: string;
}

export const KEY_HINTS: KeyHint[] = [
    { group: '工具', keys: 'V', desc: '选择：点选 / 框选 / 拖动' },
    { group: '工具', keys: 'S', desc: '长条：按住拖出一头一尾（路径点不自动铺，点带子自己插中继）' },
    { group: '工具', keys: 'H', desc: '拖时间：按住谱面上下拖动定位时间' },
    { group: '工具', keys: 'P', desc: '变速：点一下画布加一个 BPM 变速点（右键扫掉，拖动换小节）' },
    { group: '工具', keys: 'B', desc: '回到画笔（上次用的那种）' },

    { group: '画笔', keys: '1 2 3 4 5', desc: '单键 / 划键 / 连线点 / 辅助点 / 路径点' },
    { group: '画笔', keys: 'Q W E R T', desc: '同上五个（与数字键等价）' },
    { group: '画笔', keys: '（已精简）', desc: '长条节点、轨迹、隐藏、划键方向等变体：点一下已选中的键就在形态链里循环' },

    { group: '编辑', keys: '左键', desc: '放置 / 选中；点已选中的音符换形态；拿画笔点已有音符 = 改成该类型' },
    { group: '编辑', keys: '左键横向拖动', desc: '放音符时拖出的范围就是占轨宽度（不拖则用工具栏「占轨」值）' },
    { group: '编辑', keys: '右键拖动', desc: '橡皮擦，扫过即删' },
    { group: '编辑', keys: '中键拖动', desc: '任何工具下都能拖时间' },
    { group: '编辑', keys: '拖顶部标尺', desc: '拖动播放头定位时间；滚轮也能拖（下落视图）' },
    { group: '编辑', keys: '点长条带子（选择工具）', desc: '选中这一段连接 → Delete 断开（两个键都留着，线拆成两条）' },
    { group: '编辑', keys: 'Alt + 点长条带子（选择工具）', desc: '在中间插一个中继节点；再点它切换显示/隐藏' },
    { group: '编辑', keys: '点长条带子（画笔工具）', desc: '同上：插中继节点；按住 Alt 让给画笔放音符' },
    { group: '编辑', keys: '变速工具下', desc: '点空白 = 加变速点 · 拖标记 = 换小节 · 右键扫掉；数值在右侧「变速」里改' },
    { group: '编辑', keys: 'Delete / Backspace', desc: '删除选中；选中了带子的一段时改为断开那段连接' },
    { group: '编辑', keys: '方向键（Shift 加速）', desc: '微调位置；按住 Alt 拖动 = 不吸附' },
    { group: '编辑', keys: 'Ctrl + Z / Ctrl + Shift + Z', desc: '撤销 / 重做' },
    { group: '编辑', keys: 'Ctrl + C / V / D', desc: '复制 / 粘贴到判定线 / 原地复制' },
    { group: '编辑', keys: 'Ctrl + A / Esc', desc: '全选 / 取消选择' },

    { group: '视图', keys: '空格', desc: '播放 / 暂停' },
    { group: '视图', keys: '滚轮', desc: '下落视图拖时间 · 卷帘视图滚动' },
    { group: '视图', keys: 'Ctrl + 滚轮 / [ ]', desc: '缩放' },
    { group: '视图', keys: 'M / F', desc: '切换 下落·卷帘 / 整首铺开' },
    { group: '视图', keys: 'Home / End', desc: '跳到曲首 / 最后一个音符' },

    { group: '文件', keys: 'Ctrl + S', desc: '保存（其它改动 3 秒自动保存，改 BPM/起始时间是立即保存）' },
    { group: '文件', keys: '?', desc: '打开 / 关闭操作指南（右上角「操作说明」同效）' },
];
