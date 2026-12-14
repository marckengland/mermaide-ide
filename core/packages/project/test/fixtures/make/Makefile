GO := go
.PHONY: build test check lint fmt run

build:
	$(GO) build ./...

test: build
	$(GO) test ./...

check:
	$(GO) vet ./...

lint:
	golangci-lint run

fmt:
	gofmt -w .

run:
	$(GO) run ./cmd/app
