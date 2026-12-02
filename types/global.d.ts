// 渲染层与主进程之间的最小契约。阶段 1 只做类型检查，不改变运行时结构。

export {};

declare global {
  interface TingchaoApi {
    isElectron: boolean;
    minimize(): void;
    close(): void;
    updateTrayState(state: TrayState): void;
    onTrayCommand(handler: (command: TrayCommand) => void): void;
    storeLoad(): StoreLoadResult | null;
    storeSave(db: StoreDb): void;
    storePath(): string;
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
    tracks: unknown[];
    createdAt: number;
  }

  interface StoreDb {
    version: number;
    albums: StoreAlbum[];
    liked: unknown[];
    history: unknown[];
    savedPlaylists: unknown[];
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
    paths: { library: string; credentials: string; log: string };
    schemaVersion: number;
  }

  interface Window {
    tingchao: TingchaoApi;
  }
}
