import "@typespec/http";
import "@typespec/json-schema";
import "@typespec/openapi3";

using TypeSpec.Http;
using TypeSpec.JsonSchema;

@service(#{ title: "Secret Chats" })
@server("http://localhost:5173", "Local")
namespace Messenger;

scalar UserID extends int32;
scalar ChatID extends string;
scalar Epoch extends string;
scalar TransferID extends string;

enum Algorithm { Camellia, MacGuffin }
enum Mode { ECB, CBC, PCBC, CFB, OFB, CTR, RandomDelta }
enum Padding { Zeros, `ANSI-X923`, PKCS7, ISO10126 }
enum ContactStatus { contact, incoming, outgoing }
enum ErrorCode { invalid_input, unauthenticated, forbidden, not_found, conflict, unavailable, internal }

model Error {
  code: ErrorCode;
  error: string;
}

model Credentials {
  @minLength(3) @maxLength(32) login: string;
  @minLength(8) @maxLength(72) password: string;
}

model User { id: UserID; login: string }
model Contact { id: UserID; login: string; status: ContactStatus }
model Chat {
  id: ChatID;
  a: UserID;
  b: UserID;
  peer: string;
  algorithm: Algorithm;
  mode: Mode;
  padding: Padding;
  offlinePublic?: string;
}
model ChatCreated { id: ChatID }
model ContactAction { id: UserID; action: "request" | "accept" | "reject" | "remove" | "withdraw" }
model DirectChat { id: UserID }
model SecretChat extends DirectChat { algorithm: Algorithm; mode: Mode; padding: Padding }
model CloseChat { id: ChatID }
model OfflineKey { public: string }

@route("/api") interface Api {
  @post @route("/register") register(@body body: Credentials): true | Error;
  @post @route("/login") login(@body body: Credentials): true | Error;
  @post @route("/logout") logout(): true | Error;
  @get @route("/me") me(): User | Error;
  @get @route("/users") findUser(@query login: string): User | Error;
  @get @route("/contacts") contacts(): Contact[] | Error;
  @post @route("/contacts") contact(@body body: ContactAction): true | Error;
  @get @route("/chats") chats(): Chat[] | Error;
  @post @route("/direct") direct(@body body: DirectChat): ChatCreated | Error;
  @post @route("/chats") createChat(@body body: SecretChat): ChatCreated | Error;
  @post @route("/close") close(@body body: CloseChat): true | Error;
  @post @route("/offline-key") offlineKey(@body body: OfflineKey): true | Error;
}

@jsonSchema
namespace Wire {
  model Route { chat: ChatID; epoch: Epoch; id: TransferID }
  model Join { type: "join"; chat: ChatID }
  model Leave { type: "leave" | "leave-both"; chat: ChatID }
  model Rekey { type: "rekey"; chat: ChatID; epoch: Epoch }
  model PublicKey { type: "public"; chat: ChatID; epoch: Epoch; public: string }
  model Ready { type: "ready"; chat: ChatID; epoch: Epoch }
  model Fragment extends Route { type: "fragment"; index: int32; count: int32; data: string; offline?: boolean }
  model Cancel extends Route { type: "cancel"; offline?: boolean }
  model Received extends Route { type: "received" }
  model Ack { type: "ack"; ack: string }
  model OfflineListen { type: "offline-listen"; public: string }
  union ClientEvent { join: Join, leave: Leave, rekey: Rekey, publicKey: PublicKey, ready: Ready, fragment: Fragment, cancel: Cancel, received: Received, ack: Ack, offlineListen: OfflineListen }

  model Connected { type: "connected" }
  model Refresh { type: "refresh" }
  model OfflineReady { type: "offline-ready" }
  model ChatState { type: "left" | "waiting" | "exchange" | "ready"; chat: ChatID; epoch: Epoch }
  model PeerPublicKey { type: "public"; chat: ChatID; epoch: Epoch; public: string; from: UserID }
  model IncomingFragment extends Route { type: "fragment"; index: int32; count: int32; data: string; from: UserID; ack: string; offline?: boolean; public?: string }
  model TransferEvent extends Route { type: "published" | "received" | "error" | "cancel"; index?: int32; from?: UserID; offline?: boolean }
  model ErrorEvent { type: "error"; chat?: ChatID; epoch?: Epoch; id?: TransferID; index?: int32; offline?: boolean }
  union ServerEvent { connected: Connected, refresh: Refresh, offlineReady: OfflineReady, state: ChatState, publicKey: PeerPublicKey, fragment: IncomingFragment, transfer: TransferEvent, error: ErrorEvent }
}
