package catalog

import (
	"errors"
	"testing"
)

func TestCatalogAccountContactAndChatLifecycle(t *testing.T) {
	catalog := NewWithRepository(NewMemoryRepository())
	if err := catalog.Register("ALICE", "unique password"); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Register("alice", "unique password"); !errors.Is(err, ErrConflict) {
		t.Fatalf("duplicate: %v", err)
	}
	if err := catalog.Register("bob", "unique password"); err != nil {
		t.Fatal(err)
	}
	token, _, err := catalog.Login(" alice ", "unique password")
	if err != nil {
		t.Fatal(err)
	}
	alice, key := catalog.Authenticate(token)
	if alice != 1 {
		t.Fatalf("authenticated user %d", alice)
	}
	if _, err = catalog.ContactAction(alice, 2, "accept"); !errors.Is(err, ErrConflict) {
		t.Fatalf("accept own request: %v", err)
	}
	if _, err = catalog.ContactAction(alice, 2, "request"); err != nil {
		t.Fatal(err)
	}
	if _, err = catalog.CreateChat(2, alice, "Camellia", "CTR", "PKCS7"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("unaccepted chat: %v", err)
	}
	if _, err = catalog.ContactAction(2, alice, "accept"); err != nil {
		t.Fatal(err)
	}
	chatID, err := catalog.CreateChat(alice, 2, "MacGuffin", "CBC", "Zeros")
	if err != nil {
		t.Fatal(err)
	}
	chat, err := catalog.Lookup(alice, chatID)
	if err != nil || chat.Algorithm != "MacGuffin" || chat.Peer != "bob" {
		t.Fatalf("chat %+v: %v", chat, err)
	}
	if _, err = catalog.RegisterOffline(2, "public"); err != nil {
		t.Fatal(err)
	}
	chat, _ = catalog.Lookup(alice, chatID)
	if chat.OfflinePublic != "public" {
		t.Fatalf("offline key %q", chat.OfflinePublic)
	}
	if _, err = catalog.RegisterOffline(2, "rotated"); err != nil {
		t.Fatal(err)
	}
	chat, _ = catalog.Lookup(alice, chatID)
	if chat.OfflinePublic != "rotated" {
		t.Fatalf("rotated offline key %q", chat.OfflinePublic)
	}
	if err = catalog.CancelOffline(chatID, "epoch", "transfer", 1); err != nil {
		t.Fatal(err)
	}
	if !catalog.OfflineCanceled(chatID, "epoch", "transfer") {
		t.Fatal("cancellation missing")
	}
	if err = catalog.Logout(key); err != nil {
		t.Fatal(err)
	}
	if id, _ := catalog.Authenticate(token); id != 0 {
		t.Fatalf("logout left user %d", id)
	}
}
