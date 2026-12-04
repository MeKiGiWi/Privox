export type ClientEvent =
  | Join
  | Leave
  | Rekey
  | PublicKey
  | Ready
  | Fragment
  | Cancel
  | Received
  | Ack
  | OfflineListen;
export type Fragment = Route & {
  type: "fragment";
  index: number;
  count: number;
  data: string;
  offline?: boolean;
};
export type Cancel = Route & {
  type: "cancel";
  offline?: boolean;
};
export type Received = Route & {
  type: "received";
};

export interface Join {
  type: "join";
  /**
   * This interface was referenced by `Join`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
}
export interface Leave {
  type: "leave" | "leave-both";
  /**
   * This interface was referenced by `Leave`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
}
export interface Rekey {
  type: "rekey";
  /**
   * This interface was referenced by `Rekey`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
  /**
   * This interface was referenced by `Rekey`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch: string;
}
export interface PublicKey {
  type: "public";
  /**
   * This interface was referenced by `PublicKey`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
  /**
   * This interface was referenced by `PublicKey`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch: string;
  public: string;
}
export interface Ready {
  type: "ready";
  /**
   * This interface was referenced by `Ready`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
  /**
   * This interface was referenced by `Ready`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch: string;
}
export interface Route {
  /**
   * This interface was referenced by `Route`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
  /**
   * This interface was referenced by `Route`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch: string;
  /**
   * This interface was referenced by `Route`'s JSON-Schema
   * via the `definition` "TransferID".
   */
  id: string;
}
export interface Ack {
  type: "ack";
  ack: string;
}
export interface OfflineListen {
  type: "offline-listen";
  public: string;
}

export type ServerEvent =
  | Connected
  | Refresh
  | OfflineReady
  | ChatState
  | PeerPublicKey
  | IncomingFragment
  | TransferEvent
  | ErrorEvent;
export type IncomingFragment = Route & {
  type: "fragment";
  index: number;
  count: number;
  data: string;
  /**
   * This interface was referenced by `undefined`'s JSON-Schema
   * via the `definition` "UserID".
   */
  from: number;
  ack: string;
  offline?: boolean;
  public?: string;
};
export type TransferEvent = Route & {
  type: "published" | "received" | "error" | "cancel";
  index?: number;
  /**
   * This interface was referenced by `undefined`'s JSON-Schema
   * via the `definition` "UserID".
   */
  from?: number;
  offline?: boolean;
};

export interface Connected {
  type: "connected";
}
export interface Refresh {
  type: "refresh";
}
export interface OfflineReady {
  type: "offline-ready";
}
export interface ChatState {
  type: "left" | "waiting" | "exchange" | "ready";
  /**
   * This interface was referenced by `ChatState`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
  /**
   * This interface was referenced by `ChatState`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch: string;
}
export interface PeerPublicKey {
  type: "public";
  /**
   * This interface was referenced by `PeerPublicKey`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
  /**
   * This interface was referenced by `PeerPublicKey`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch: string;
  public: string;
  /**
   * This interface was referenced by `PeerPublicKey`'s JSON-Schema
   * via the `definition` "UserID".
   */
  from: number;
}
export interface Route {
  /**
   * This interface was referenced by `Route`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat: string;
  /**
   * This interface was referenced by `Route`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch: string;
  /**
   * This interface was referenced by `Route`'s JSON-Schema
   * via the `definition` "TransferID".
   */
  id: string;
}
export interface ErrorEvent {
  type: "error";
  /**
   * This interface was referenced by `ErrorEvent`'s JSON-Schema
   * via the `definition` "ChatID".
   */
  chat?: string;
  /**
   * This interface was referenced by `ErrorEvent`'s JSON-Schema
   * via the `definition` "Epoch".
   */
  epoch?: string;
  /**
   * This interface was referenced by `ErrorEvent`'s JSON-Schema
   * via the `definition` "TransferID".
   */
  id?: string;
  index?: number;
  offline?: boolean;
}

export type Wire = ClientEvent
export type ServerWire = ServerEvent
