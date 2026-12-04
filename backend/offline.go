package main

import (
	"context"
	"coursework/internal/catalog"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	amqp "github.com/rabbitmq/amqp091-go"
	"net/http"
	"time"
)

const offlineTTL = 7 * 24 * time.Hour

func (s *server) registerOffline(w http.ResponseWriter, r *http.Request, id int) {
	var v struct{ Public string }
	if !read(w, r, &v) {
		return
	}
	if !validHex(v.Public, 256) {
		bad(w, 400, "Неверный открытый ключ")
		return
	}
	result, err := s.relay.db.Exec("INSERT INTO offline_keys VALUES(?,?) ON CONFLICT(user) DO NOTHING", id, v.Public)
	if err != nil {
		bad(w, 500, "Ошибка сохранения открытого ключа")
		return
	}
	if !affected(result, nil) {
		var stored string
		if s.relay.db.QueryRow("SELECT public FROM offline_keys WHERE user=?", id).Scan(&stored) != nil || stored != v.Public {
			bad(w, 409, "Офлайн-ключ этого аккаунта находится в другом профиле браузера")
			return
		}
	} else {
		rows, err := s.relay.db.Query("SELECT DISTINCT CASE WHEN a=?1 THEN b ELSE a END FROM chats WHERE ?1 IN(a,b) AND closed=0", id)
		if err == nil {
			var ids []int
			for rows.Next() {
				var other int
				if rows.Scan(&other) == nil {
					ids = append(ids, other)
				}
			}
			rows.Close()
			s.relay.mu.Lock()
			s.relay.notify(ids...)
			s.relay.mu.Unlock()
		}
	}
	jsonOut(w, true)
}

func validHex(value string, size int) bool {
	if len(value) != size*2 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func offlineQueue(ch *amqp.Channel, id int) (amqp.Queue, error) {
	return ch.QueueDeclare(fmt.Sprintf("offline.%d", id), true, false, false, false, amqp.Table{
		"x-message-ttl": int32(offlineTTL / time.Millisecond), "x-max-length": int32(1024),
		"x-max-length-bytes": int32(64 * 1024 * 1024), "x-overflow": "reject-publish", "x-single-active-consumer": true,
	})
}

func (s *server) handleOffline(p *peer, ch *amqp.Channel, m event, done <-chan struct{}) {
	fail := func() {
		s.send(p.id, event{Type: "error", Offline: true, Chat: m.Chat, Epoch: m.Epoch, ID: m.ID, Index: m.Index})
	}
	if m.Type == "offline-listen" {
		if p.offline != nil {
			return
		}
		var key string
		if s.relay.db.QueryRow("SELECT public FROM offline_keys WHERE user=?", p.id).Scan(&key) != nil || key != m.Public {
			fail()
			return
		}
		inbox, err := s.relay.broker.Channel()
		if err != nil {
			fail()
			return
		}
		q, err := offlineQueue(inbox, p.id)
		if err == nil {
			err = inbox.Qos(520, 0, false)
		}
		if err != nil {
			_ = inbox.Close()
			fail()
			return
		}
		deliveries, err := inbox.Consume(q.Name, "", false, false, false, false, nil)
		if err != nil {
			_ = inbox.Close()
			fail()
			return
		}
		p.offline = inbox
		s.send(p.id, event{Type: "offline-ready"})
		go s.consumeOffline(p, deliveries, done)
		return
	}
	if !validHex(m.Epoch, 24) || !hexID(m.ID) {
		fail()
		return
	}
	c, err := s.lookup(p.id, m.Chat)
	if err != nil {
		fail()
		return
	}
	other := c.Other(p.id)
	if m.Type == "cancel" {
		_, _ = s.relay.db.Exec("DELETE FROM offline_cancel WHERE expires<?", time.Now().Unix())
		if _, err = s.relay.db.Exec("INSERT OR IGNORE INTO offline_cancel VALUES(?,?,?,?)", m.Chat, m.Epoch, m.ID, time.Now().Add(offlineTTL).Unix()); err != nil {
			fail()
			return
		}
		for _, uid := range []int{p.id, other} {
			if client := s.relay.peers[uid]; client != nil {
				for ack, d := range client.pending {
					if d.m.Offline && d.m.Chat == m.Chat && d.m.Epoch == m.Epoch && d.m.ID == m.ID {
						_ = d.d.Ack(false)
						delete(client.pending, ack)
					}
				}
			}
		}
		s.send(other, event{Type: "cancel", Offline: true, Chat: m.Chat, Epoch: m.Epoch, ID: m.ID})
		return
	}
	if m.Type != "fragment" || p.offline == nil || c.OfflinePublic == "" || m.Count < 1 || m.Count > maxChunks ||
		m.Index < 0 || m.Index >= m.Count || len(m.Data) > base64.StdEncoding.EncodedLen(chunkBytes) {
		fail()
		return
	}
	data, err := base64.StdEncoding.DecodeString(m.Data)
	if err != nil || len(data) == 0 || (m.Index < m.Count-1 && len(data) != chunkBytes) {
		fail()
		return
	}
	if s.offlineCanceled(m) {
		fail()
		return
	}
	q, err := offlineQueue(ch, other)
	if err != nil {
		fail()
		return
	}
	m.From = p.id
	m.Ack = ""
	m.Public = ""
	body, err := json.Marshal(m)
	if err != nil {
		fail()
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	confirmation, err := ch.PublishWithDeferredConfirmWithContext(ctx, "", q.Name, true, false, amqp.Publishing{
		ContentType: "application/json", Body: body, DeliveryMode: amqp.Persistent,
	})
	if err != nil {
		fail()
		return
	}
	ok, err := confirmation.WaitContext(ctx)
	if err != nil {
		p.ws.Close()
		return
	}
	select {
	case <-p.returned:
		fail()
		return
	default:
	}
	if !ok {
		fail()
		return
	}
	s.send(p.id, event{Type: "published", Offline: true, Chat: m.Chat, Epoch: m.Epoch, ID: m.ID, Index: m.Index})
}

func (s *server) offlineCanceled(m event) bool {
	var marked int
	err := s.relay.db.QueryRow("SELECT 1 FROM offline_cancel WHERE chat=? AND epoch=? AND id=?", m.Chat, m.Epoch, m.ID).Scan(&marked)
	return err == nil
}

func (s *server) consumeOffline(p *peer, stream <-chan amqp.Delivery, done <-chan struct{}) {
	defer p.ws.Close()
	for {
		select {
		case <-done:
			return
		case d, ok := <-stream:
			if !ok {
				return
			}
			var m event
			if json.Unmarshal(d.Body, &m) != nil {
				_ = d.Reject(false)
				continue
			}
			s.relay.mu.Lock()
			if s.relay.peers[p.id] != p {
				s.relay.mu.Unlock()
				_ = d.Reject(true)
				return
			}
			c, err := s.lookup(p.id, m.Chat)
			if err != nil || c.Other(p.id) != m.From || s.offlineCanceled(m) {
				_ = d.Ack(false)
				s.relay.mu.Unlock()
				continue
			}
			m.Ack = catalog.Token()
			m.Public = c.OfflinePublic
			d.Body = nil
			p.pending[m.Ack] = delivery{event{Offline: true, Chat: m.Chat, Epoch: m.Epoch, ID: m.ID}, d}
			sent := s.send(p.id, m)
			s.relay.mu.Unlock()
			if !sent {
				return
			}
			ack := m.Ack
			time.AfterFunc(100*time.Second, func() {
				s.relay.mu.Lock()
				defer s.relay.mu.Unlock()
				if _, ok := p.pending[ack]; s.relay.peers[p.id] == p && ok {
					p.ws.Close()
				}
			})
		}
	}
}
