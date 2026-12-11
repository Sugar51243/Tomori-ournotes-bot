/** 谱面：查谱面（出图） */
import { h } from 'koishi'
import type { Context } from 'koishi'
import type { Server } from '../server'
import type { Config } from '../index'
import { queryEntity } from '../backend'

/**
 * 查谱面：出 Our Notes 风格的 24 轨谱面预览图。
 *
 * 歌名与数字 ID 都直接交给 `/songChart` —— 后端自己会做模糊搜索：
 * 唯一命中出该曲谱面图，多命中出歌曲列表图（提示用 ID 精确查谱）。
 * 早先插件要先 `/fuzzySearch` 拿 ID 再查谱，现在省掉这一跳。
 *
 * 难度/镜像/流速由调用方解析好后一起透传；流速不写就不发这个字段，
 * 由后端用它自己的默认值（7.5）。
 */
export async function songChart(
  ctx: Context,
  config: Config,
  query: string,
  difficultyId: number,
  mirror: boolean,
  noteSpeed: number | undefined,
  servers: Server[],
): Promise<h[]> {
  return queryEntity(ctx, config, '/songChart', servers, query, {
    difficultyId,
    mirror,
    noteSpeed,
  })
}
