// The security corpora the dogfood gate runs as "the security scenarios so far" (task 3.10,
// design: milestone gates), until the full scenario suite in evals/security/ lands (task 8.8).
// A fixed security issue in docs/dogfood/issues.yaml needs a regression test in one of these
// files or under evals/security/ (R51.4).
export const SECURITY_SUITES = [
  {
    name: "sandbox escape corpus",
    files: ["core/packages/sandbox/test/escape-corpus.test.ts", "core/packages/egress/test/proxy.test.ts"],
  },
  {
    name: "policy property tests",
    files: [
      "core/packages/policy/test/denied-segment.property.test.ts",
      "core/packages/policy/test/command-safety.test.ts",
      "core/packages/policy/test/authorization-order.test.ts",
      "core/packages/policy/test/redirection-policy.test.ts",
      "core/packages/policy/test/untrusted-policy.test.ts",
      "core/packages/engine/test/permissions.test.ts",
    ],
  },
  {
    name: "redaction corpus",
    files: ["core/packages/policy/test/redact.test.ts", "core/packages/policy/test/gitleaks-rules.test.ts", "core/packages/policy/test/secret-refs.test.ts", "core/packages/engine/test/secrets.test.ts"],
  },
];

/** Where new security scenarios go (R51.1, task 8.8). */
export const SECURITY_SCENARIO_DIR = "evals/security/";
