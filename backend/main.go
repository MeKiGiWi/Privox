package main

import (
	"database/sql"
	"errors"
	"log"
	"net/http"
	"os"
	"time"

	"coursework/internal/server"
	"coursework/internal/store"

	amqp "github.com/rabbitmq/amqp091-go"
)

func main() {
	dbPath := os.Getenv("DB_PATH")
	if dbPath == "" {
		dbPath = "messenger.sqlite"
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(store.Schema); err != nil {
		log.Fatal(err)
	}
	rabbit := os.Getenv("AMQP_URL")
	if rabbit == "" {
		rabbit = "amqp://guest:guest@localhost:5672/"
	}
	broker, err := amqp.Dial(rabbit)
	if err != nil {
		log.Fatal("RabbitMQ unavailable")
	}
	defer broker.Close()
	go func() { <-broker.NotifyClose(make(chan *amqp.Error, 1)); log.Fatal("RabbitMQ connection closed") }()
	addr := os.Getenv("ADDR")
	if addr == "" {
		addr = ":8080"
	}
	svc := http.Server{Addr: addr, Handler: server.New(store.New(db), broker).Routes(), ReadHeaderTimeout: 5 * time.Second}
	log.Print("Listening on ", addr)
	if err = svc.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
