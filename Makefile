.DEFAULT_GOAL := help
.PHONY: help all build backend frontend contracts test docker-build up down clean

help:
	@printf '%s\n' \
		'make build         - собрать контракты, backend и frontend' \
		'make test          - запустить backend и frontend тесты' \
		'make up            - собрать и запустить проект через Docker Compose' \
		'make docker-build  - собрать Docker-образы' \
		'make down          - остановить Docker Compose' \
		'make clean         - удалить bin и frontend/dist'

all: build

build: contracts backend frontend

backend:
	CGO_ENABLED=0 go build -C backend -trimpath -o ../bin/messenger .

frontend:
	npm run build --prefix frontend

contracts:
	npm run generate --prefix contracts

test:
	go test -C backend -race ./...
	npm test --prefix frontend

docker-build:
	docker compose build

up:
	docker compose up --build

down:
	docker compose down

clean:
	rm -rf bin frontend/dist
