// 分类体系：两层、14 个入口。
// 不走 B 站分区接口（那批已失效/被风控），改用搜索关键词，
// 每个分类既能翻页取单曲，也能取到「合集」形式的歌单。

export type CategoryGroup = 'genre' | 'scene';

export interface Category {
  id: string;
  name: string;
  group: CategoryGroup;
  keyword: string;
  hint: string;
}

export interface CategorySummary {
  id: string;
  name: string;
  group: CategoryGroup;
  hint: string;
}

export const CATEGORIES: Category[] = [
  { id: 'huayu', name: '华语流行', group: 'genre', keyword: '华语流行 歌曲', hint: '国语粤语热歌' },
  { id: 'western', name: '欧美热歌', group: 'genre', keyword: '欧美 流行歌曲', hint: 'Billboard 热门' },
  { id: 'jpop', name: '日韩音乐', group: 'genre', keyword: '日韩 音乐 歌曲', hint: 'J-Pop K-Pop' },
  { id: 'instrumental', name: '纯音乐', group: 'genre', keyword: '纯音乐 轻音乐', hint: '钢琴 吉他 治愈' },
  { id: 'rock', name: '摇滚', group: 'genre', keyword: '摇滚 音乐', hint: '乐队 现场' },
  { id: 'electronic', name: '电子', group: 'genre', keyword: '电子音乐 EDM', hint: '电音 Remix' },
  { id: 'folk', name: '民谣', group: 'genre', keyword: '民谣 歌曲', hint: '吉他弹唱' },
  { id: 'rap', name: '说唱', group: 'genre', keyword: '说唱 嘻哈 歌曲', hint: 'Hip-Hop' },
  { id: 'classical', name: '古典', group: 'genre', keyword: '古典音乐', hint: '交响 钢琴曲' },
  { id: 'jazz', name: '爵士', group: 'genre', keyword: '爵士乐', hint: 'Jazz Bossa' },
  { id: 'focus', name: '学习专注', group: 'scene', keyword: '学习 专注 BGM', hint: '写作业不打扰' },
  { id: 'sleep', name: '睡眠助眠', group: 'scene', keyword: '助眠 白噪音 轻音乐', hint: '睡前放松' },
  { id: 'workout', name: '运动健身', group: 'scene', keyword: '健身 运动 BGM 燃', hint: '跑步撸铁' },
  { id: 'commute', name: '通勤路上', group: 'scene', keyword: '通勤 歌单 音乐', hint: '路上听' },
];

const BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));

export function getCategory(id: string): Category | null {
  return BY_ID.get(id) || null;
}

export function listCategories(): CategorySummary[] {
  return CATEGORIES.map(({ id, name, group, hint }) => ({ id, name, group, hint }));
}
