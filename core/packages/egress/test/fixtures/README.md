Test-only TLS material for the egress tests: a self-signed CA (`ca.pem`, its key discarded) and a
`localhost` / `127.0.0.1` server certificate signed by it (`server.pem`, `server.key`). Nothing
outside the tests trusts them.
