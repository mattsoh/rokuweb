.PHONY: help setup devices up down restart logs ps update test

help:
	@echo "make setup    create .env from .env.example"
	@echo "make devices  list capture card video/audio devices and formats"
	@echo "make up       build and start everything"
	@echo "make down     stop everything"
	@echo "make logs     follow logs"
	@echo "make update   git pull and rebuild"
	@echo "make test     run app unit tests (needs Node 22+)"

.env:
	cp .env.example .env
	@echo "Created .env; edit it, then run 'make up'."

setup: .env

devices:
	docker compose run --rm --build rokuweb detect

up: .env
	docker compose up -d --build
	@echo "Open http://$$(hostname -I 2>/dev/null | awk '{print $$1}' || echo localhost):$$(grep -E '^PORT=' .env | cut -d= -f2 || echo 8070)"

down:
	docker compose down

restart:
	docker compose restart

logs:
	docker compose logs -f --tail 100

ps:
	docker compose ps

update:
	git pull --ff-only
	docker compose up -d --build

test:
	npm test
