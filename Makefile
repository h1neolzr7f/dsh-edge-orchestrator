.PHONY: build test test-go test-plugin-unit validate-protocol bench demo docker-up docker-down clean

build:
	bash scripts/build.sh

test: test-go test-plugin-unit validate-protocol

test-go:
	bash scripts/check.sh

test-plugin-unit:
	node --test integrations/dsh-cordis-plugin/test/unit.test.mjs

validate-protocol:
	node scripts/validate-protocol.mjs

bench:
	node scripts/bench-cordis.mjs

demo:
	bash scripts/demo-v1-full.sh

docker-up:
	docker compose up --build -d

docker-down:
	docker compose down -v

clean:
	rm -rf bin dist
