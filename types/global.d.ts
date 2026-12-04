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
    lastAlbum: string;
    cookie: string;
    loginUser: { [key: string]: unknown } | null;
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
    settings: StoreSettings;
    stats: { totalPlayed: number };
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
    index: number;
    current: PlayerTrack | null;
    chapters: ChapterMark[];
    loop: string;
    audioRetried: boolean;
    pendingSeek: number | null;
    skipCount: number;
  }

  interface Window {
    tingchao?: TingchaoApi;
    Store?: unknown;
  }
}
