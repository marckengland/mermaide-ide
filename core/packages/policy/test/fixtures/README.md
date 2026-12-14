# Test fixtures

`gitleaks-samples.json.gz` holds the true- and false-positive samples gitleaks v8.30.1 checks its
rules against (`gitleaks/gitleaks@83d9cd684c87d95d656c1458ef04895a7f1cbd8e`,
`cmd/generate/config/rules/*.go`), MIT licensed, Copyright (c) 2019 Zachary Rice (see
`core/licenses/gitleaks-gitleaks.LICENSE`). They were captured by running that commit's
`cmd/generate/config` with `utils.Validate` and `utils.ValidateWithPaths` also writing each rule's
samples out, so the randomly generated ones are frozen too. The file is gzipped so the fake keys
in it don't trip secret scanners. `gitleaks-rules.test.ts` reads it.
