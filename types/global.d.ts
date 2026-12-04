// 渲染层与主进程之间的最小契约。阶段 1 只做类型检查，不改变运行时结构。

export {};

declare global {
  // public/vendor/qrcode.js 是 vendored 的第三方库，全局暴露 qrcode(typeNumber, level)。
  function qrcode(typeNumber: number, errorCorrectionLevel: string): {
    addData(data: string, mode?: string): void;
    make(): void;
    createDataURL(cellSize?: number, margin?: number): string;
  };

  interface TingchaoApi {
    isElectron: boolean;
    minimize(): void;
    close(): void;
    updateTrayState(state: TrayState): void;
    onTrayCommand(handler: (command: TrayCommand) => void): void;
    storeLoad(): StoreLoadResult | null;
    storeSave(db: StoreDb): void;
    storePath(): string;
    storeBackup(): string;
    storeFlush(): boolean;
    appLogPath(): string;
    /** 在系统文件管理器里打开数据目录；成功返回 true。 */
    openDataDir(): Promise<boolean>;
  }

  interface TrayState {
    title: string;
    author: string;
    currentTime: number;
    duration: number;
    playing: boolean;
    volume: number;
    muted: boolean;
    quality: 'auto' | 'standard' | 'low';
    loop: 'list' | 'single' | 'none';
    shuffle?: boolean;
    /** 定时关闭：0 关闭；正整数为分钟数；'track' 为播完当前这首。 */
    sleepTimer?: number | 'track';
    /** 当前皮肤的背景色（十六进制），主进程用来设置窗口底色 */
    bg?: string;
    queueLength: number;
    view: string;
  }

  interface TrayCommand {
    type: string;
    value?: unknown;
  }

  interface Track {
    bvid: string;
    cid: string | number;
    title: string;
    author: string;
    pic: string;
    duration: number;
  }

  interface HistoryTrack extends Track {
    playedAt: number;
  }

  interface SavedPlaylist {
    id: string;
    kind: string;
    seedBvid: string;
    title: string;
    cover: string;
    author: string;
    epCount: number;
    savedAt: number;
  }

  interface StoreSettings {
    quality: string;
    volume: number;
    loop: string;
    cookie: string;
    loginUser: { [key: string]: unknown } | null;
    /** 发现页单曲排序：foryou=猜你喜欢 / totalrank / pubdate / click。 */
    feedOrder: string;
    /** 随机播放：入队时把当前曲之后的顺序打乱。 */
    shuffle?: boolean;
    /** 当前皮肤 id；default 表示内置默认配色。 */
    skin?: string;
    /** 播放速度倍率；白名单 0.75/1/1.25/1.5/1.75/2。 */
    rate?: number;
    /** 断点续播开关；默认 true。 */
    resume?: boolean;
    /** 响度均衡开关；默认 false。 */
    normalizeLoudness?: boolean;
  }

  /** 设置页里的一款皮肤。 */
  interface SkinEntry {
    id: string;
    name: string;
    version: string;
    author: string;
    builtin: boolean;
    hasStyle: boolean;
    hasPreview: boolean;
    bg: string;
    accent: string;
    desc: string;
  }

  // 播放统计。独立一张表而不是塞进 history：history 有 500 条上限会淘汰老条目，
  // 而「常听」需要长期累积。字段含义见 lib/taste.ts 的 PlayStatSignal。
  interface PlayStat {
    bvid: string;
    cid: string | number;
    title: string;
    author: string;
    mid: string;
    duration: number;
    playCount: number;
    listenSec: number;
    finishCount: number;
    skipCount: number;
    manualCount: number;
    lastPlayedAt: number;
  }

  /** 一首的断点续播位置。schema v6 新增。 */
  interface ResumeEntry {
    t: number;
    dur: number;
    at: number;
  }

  interface StoreAlbum {
    id: string;
    name: string;
    tracks: Track[];
    createdAt: number;
  }

  interface StoreDb {
    version: number;
    albums: StoreAlbum[];
    liked: Track[];
    history: HistoryTrack[];
    savedPlaylists: SavedPlaylist[];
    /** bvid → 播放统计。schema v3 新增。 */
    playStats: { [bvid: string]: PlayStat };
    /** 负反馈 bvid 列表。schema v3 新增。 */
    disliked: string[];
    /** bvid:cid → 续播位置。schema v6 新增。 */
    resume: { [key: string]: ResumeEntry };
    settings: StoreSettings;
  }

  interface StoreCredentials {
    cookie: string;
    loginUser: { [key: string]: unknown } | null;
  }

  interface StoreLoadResult {
    db: StoreDb | null;
    fromFile: boolean;
    dir: string;
    paths: { library: string; credentials: string; backups: string; log: string };
    schemaVersion: number;
  }

  // ---------- 渲染层（public/app.js） ----------
  // 前端数据比存储层宽松：B 站返回里作者、封面、时长偶有缺失，界面要能降级显示。

  interface PlayerTrack {
    bvid: string;
    title: string;
    author: string;
    pic: string;
    duration: number;
    cid?: string | number;
    views?: number;
    playedAt?: number;
    [key: string]: any;
  }

  interface ChapterMark {
    from: number;
    to: number;
    title: string;
  }

  interface FeedState {
    items: PlayerTrack[];
    rendered: number;
    page: number;
    hasMore: boolean;
    loading: boolean;
    source: string;
    category: string;
    /** foryou=猜你喜欢 / totalrank / pubdate / click */
    order?: string;
    /** 列表头部是否注入了个性化候选。续页仍是搜索结果，所以不能靠 source 判断。 */
    personalized?: boolean;
    /** 当前在列表头部的这一批个性化推荐的 bvid：换一批时整批换掉。 */
    personalizedBvids?: string[];
    /** 这一页里展示过的所有个性化推荐（含被换掉的），换一批时交给服务端排除。 */
    seen?: string[];
    shuffling?: boolean;
    gen?: number;
    failed?: boolean;
  }

  interface SearchState {
    keyword: string;
    type: string;
    order: string;
    items: PlayerTrack[];
    rendered: number;
    page: number;
    hasMore: boolean;
    loading: boolean;
    seq: number;
    cooldown: number;
  }

  interface PlaylistView {
    loading: boolean;
    seedBvid: string;
    seasonId?: string | number;
    title: string;
    cover?: string;
    author?: string;
    intro?: string;
    epCount?: number;
    duration?: number;
    kind?: string;
    snapshot?: boolean;
    chapters?: ChapterMark[];
    episodes: PlayerTrack[];
    [key: string]: any;
  }

  interface PlaylistsState {
    items: any[];
    compilations: any[];
    loading: boolean;
    category: string;
  }

  interface QueueContext {
    type: string;
    category?: string;
    keyword?: string;
    id?: string;
    label?: string;
    [key: string]: any;
  }

  interface PlayerState {
    view: string;
    prevView: string;
    category: string;
    categories: Array<{ id: string; name: string; group: string; hint?: string }>;
    feed: FeedState;
    playlists: PlaylistsState;
    search: SearchState;
    playlist: PlaylistView | null;
    playlistCache: Map<string, any>;
    albumId: string;
    queue: PlayerTrack[];
    queueContext: QueueContext | null;
    /** 用户手动增删过当前队列后置真：滚动续页不再往队列里自动追加。 */
    queueTrimmed?: boolean;
    shuffle: boolean;
    /** 这一队曲目入队时的原始顺序，关掉随机播放时按它还原。 */
    queueSource?: PlayerTrack[];
    index: number;
    current: PlayerTrack | null;
    chapters: ChapterMark[];
    loop: string;
    audioRetried: boolean;
    pendingSeek: number | null;
    /** 音轨元数据到齐后要跳到的续播位置。 */
    pendingResume?: { t: number; key: string } | null;
    skipCount: number;
  }

  /** public/loudness.js 暴露的响度均衡接口。 */
  interface LoudnessApi {
    attach(el: HTMLAudioElement): boolean;
    setEnabled(on: boolean): void;
    isSupported(): boolean;
    targetGainDb(rmsDb: number): number;
  }

  interface Window {
    tingchao?: TingchaoApi;
    Store?: unknown;
    Loudness?: LoudnessApi;
  }
}
