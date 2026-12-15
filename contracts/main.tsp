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
}
model ChatCreated { id: ChatID }
model Session { token: string }
model ContactAction { id: UserID; action: "request" | "accept" | "reject" | "remove" | "withdraw" }
model SecretChat { id: UserID; algorithm: Algorithm; mode: Mode; padding: Padding }
model CloseChat { id: ChatID }

@route("/api") interface Api {
  @post @route("/register") register(@body body: Credentials): true | Error;
  @post @route("/login") login(@body body: Credentials): Session | Error;
  @post @route("/logout") logout(): true | Error;
  @get @route("/me") me(): User | Error;
  @get @route("/users") findUser(@query login: string): User | Error;
  @get @route("/contacts") contacts(): Contact[] | Error;
  @post @route("/contacts") contact(@body body: ContactAction): true | Error;
  @get @route("/chats") chats(): Chat[] | Error;
  @post @route("/chats") createChat(@body body: SecretChat): ChatCreated | Error;
  @post @route("/close") close(@body body: CloseChat): true | Error;
}

namespace Wire {
  model Route { chat: ChatID; epoch: Epoch; id: TransferID }
  model Join { type: "join"; chat: ChatID }
  model Leave { type: "leave" | "leave-both"; chat: ChatID }
  model Rekey { type: "rekey"; chat: ChatID; epoch: Epoch }
  model PublicKey { type: "public"; chat: ChatID; epoch: Epoch; public: string }
  model Ready { type: "ready"; chat: ChatID; epoch: Epoch }
  model Fragment extends Route { type: "fragment"; index: int32; count: int32; data: string }
  model Cancel extends Route { type: "cancel" }
  model Ack { type: "ack"; ack: string }
  model Listen { type: "listen" }
  union ClientEvent { join: Join, leave: Leave, rekey: Rekey, publicKey: PublicKey, ready: Ready, fragment: Fragment, cancel: Cancel, ack: Ack, listen: Listen }

  model Connected { type: "connected" }
  model Refresh { type: "refresh" }
  model DeliveriesReady { type: "deliveries-ready" }
  model ChatState { type: "left" | "waiting" | "exchange" | "ready"; chat: ChatID; epoch: Epoch }
  model PeerPublicKey { type: "public"; chat: ChatID; epoch: Epoch; public: string; from: UserID }
  model IncomingFragment extends Route { type: "fragment"; index: int32; count: int32; data: string; from: UserID; ack: string }
  model TransferEvent extends Route { type: "published" | "cancel"; index?: int32; from?: UserID }
  model ErrorEvent { type: "error"; chat?: ChatID; epoch?: Epoch; id?: TransferID; index?: int32 }
  union ServerEvent { connected: Connected, refresh: Refresh, deliveriesReady: DeliveriesReady, state: ChatState, publicKey: PeerPublicKey, fragment: IncomingFragment, transfer: TransferEvent, error: ErrorEvent }
}

@jsonSchema
union WireSchema { Wire.ClientEvent, Wire.ServerEvent }
