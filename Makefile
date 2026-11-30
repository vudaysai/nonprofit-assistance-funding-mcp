COMPOSE ?= docker compose

.PHONY: help build up reset start test check demo schemas down clean

help: ## List targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  %-8s %s\n", $$1, $$2}'

build: ## Build the runtime and dev images
	$(COMPOSE) --profile app --profile dev build

up: ## Start Postgres and wait until healthy
	$(COMPOSE) up -d --wait db

reset: up ## Drop, migrate and seed the database (separate from startup)
	$(COMPOSE) run --rm app node dist/scripts/reset-db.js

start: up ## Run the stdio MCP server interactively, e.g. make start STAFF=staff_cb_manager
	$(COMPOSE) run --rm -i -T -e STAFF_ID=$(STAFF) app

test: up ## Run the full test suite in the dev container
	$(COMPOSE) run --rm dev npm test

check: up ## Typecheck, lint and test in the dev container
	$(COMPOSE) run --rm dev npm run check

demo: reset ## Reset, then run the scripted MCP client demo (3 identities)
	$(COMPOSE) run --rm -e MCP_SERVER_LOG_LEVEL=warn app node dist/scripts/demo-client.js

schemas: up ## Write live tool schemas to docs/tool-schemas.json (host mode)
	npm run dump-schemas

down: ## Stop containers (keeps data volume)
	$(COMPOSE) --profile app --profile dev down

clean: ## Stop containers and delete the data volume
	$(COMPOSE) --profile app --profile dev down -v
