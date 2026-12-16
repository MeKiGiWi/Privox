package store

import (
	"database/sql"
	"errors"
	"testing"
)

func TestStoreAccountContactAndChatLifecycle(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(Schema); err != nil {
		t.Fatal(err)
	}
	store := New(db)
	if err := store.Register("ALICE", "unique password"); err != nil {
		t.Fatal(err)
	}
	if err := store.Register("alice", "unique password"); !errors.Is(err, ErrConflict) {
		t.Fatalf("duplicate: %v", err)
	}
	if err := store.Register("bob", "unique password"); err != nil {
		t.Fatal(err)
	}
	token, _, err := store.Login(" alice ", "unique password")
	if err != nil {
		t.Fatal(err)
	}
	alice, key := store.Authenticate(token)
	if alice != 1 {
		t.Fatalf("authenticated user %d", alice)
	}
	if _, err = store.ContactAction(alice, 2, "accept"); !errors.Is(err, ErrConflict) {
		t.Fatalf("accept own request: %v", err)
	}
	if _, err = store.ContactAction(alice, 2, "request"); err != nil {
		t.Fatal(err)
	}
	if _, err = store.CreateChat(2, alice, "Camellia", "CTR", "PKCS7"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("unaccepted chat: %v", err)
	}
	if _, err = store.ContactAction(2, alice, "accept"); err != nil {
		t.Fatal(err)
	}
	chatID, err := store.CreateChat(alice, 2, "MacGuffin", "CBC", "Zeros")
	if err != nil {
		t.Fatal(err)
	}
	chat, err := store.Lookup(alice, chatID)
	if err != nil || chat.Algorithm != "MacGuffin" || chat.Peer != "bob" {
		t.Fatalf("chat %+v: %v", chat, err)
	}
	if err = store.CancelDelivery(chatID, "epoch", "transfer", 1); err != nil {
		t.Fatal(err)
	}
	if !store.DeliveryCanceled(chatID, "epoch", "transfer") {
		t.Fatal("cancellation missing")
	}
	if err = store.Logout(key); err != nil {
		t.Fatal(err)
	}
	if id, _ := store.Authenticate(token); id != 0 {
		t.Fatalf("logout left user %d", id)
	}
}
