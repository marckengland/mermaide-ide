# Choose a local model for this machine

Run **Mermaide: Recommend Local Models**, or choose **Check hardware and recommend local models** while configuring a local provider in **Set Up Mermaide**. Select the runtime, context length and backend assumption. Opening recommendations inspects hardware and local runtime metadata without generating text, launching a runtime or downloading a model.

The runtime must already be running. Inspection supports catalog providers using the Ollama or LM Studio adapter at a literal loopback address (`127.0.0.1` or `::1`). Remote, LAN and hostname endpoints remain usable through ordinary provider configuration, but are excluded from this machine's calibration. Redirects, credentials in URLs and reverse-proxy path prefixes are refused. These intra-machine requests use Core Egress with a direct literal-loopback transport, normal auditing, certificates and local-only policy. They bypass HTTP proxies so a proxy cannot impersonate this machine or receive a local bearer. Other provider requests retain their normal proxy behavior.

## Read fit and speed assumptions

Select a model and quantization to open read-only details. The preview shows CPU, RAM, available memory, detected GPU and VRAM, unified-memory status, runtime version, backend, context length and estimated memory use. Missing catalog or hardware facts stay **Unknown**. A catalog candidate is not a claim that the model is installed.

Mermaide treats CPU RAM, dedicated VRAM and unified memory as separate pools. It never adds Apple GPU memory to system RAM. The estimate includes weights, an FP16 KV cache at the selected full context, and a runtime reserve of at least 0.5 GiB or 10% of weights. It leaves 2 GiB of currently available CPU or unified memory, or 0.5 GiB of dedicated VRAM, for other work. Dedicated-GPU execution independently requires 2 GiB of available system RAM for loading/runtime work. Fit describes a fresh load using currently available memory. It does not credit memory already occupied by an existing model, so a resident model can leave insufficient free memory for another load. The completion notice still shows its newly verified throughput immediately. A fit is an estimate rather than an OOM guarantee. Close other memory-heavy applications or reduce context if nothing fits.

Speed labels distinguish:

- **Measured here:** a successful saved run matches this host, hardware, runtime configuration, model revision, quantization, context and backend.
- **Measured on matching hardware:** successful evidence matches the hardware class and other identities, but belongs to another host/profile.
- **Calibrated estimate:** a successful run on this host is scaled for a different context's estimated memory footprint.
- **Formula estimate:** an explicitly assumed effective bandwidth divided by the weight/KV/runtime footprint. Defaults are 8 GiB/s for CPU, 40 GiB/s for Metal and 100 GiB/s for CUDA or ROCm. These are formula inputs, not measured device specifications.
- **Unknown:** required facts or valid measurements are unavailable. A failed latest run does not fall back to an older successful measured-here claim.

Decode throughput and time to first token are separate. The initial Ollama benchmark reports decode throughput from `eval_count` and `eval_duration`; it leaves time to first token unknown. Its synthetic prompt is short. Selecting a 32K context configures cache capacity but does not measure a 32K prefill or predict its latency.

[llmfit](https://github.com/AlexsJones/llmfit) informed the fit/provenance design. Mermaide uses its own TypeScript catalog and does not run or embed llmfit. Ollama metrics follow its [native API](https://github.com/ollama/ollama/blob/main/docs/api.md). The [LM Studio v1 API](https://lmstudio.ai/docs/developer/rest) does not report a stable inference-engine revision, so LM Studio benchmark metrics keep **Unknown** provenance. They are displayed as runtime-reported values and never reused as measured-here evidence. Its catalog comparisons remain estimates or unknown.

## Run an optional calibration

For an installed, matching quantization with sufficient available memory, choose **Run local calibration** and confirm **Use local compute for this calibration**. This sends a fixed synthetic prompt with at most 64 output tokens and a 120-second deadline. Ollama may load the installed model and retain it for 60 seconds so `/api/ps` can verify the actual context and CPU or full-GPU placement. The result is reusable only while that loaded-instance lease stays unchanged. Unloading, another generation, a configuration reload or daemon restart invalidates it. LM Studio requires an already-loaded exact-context instance and uses stateless native chat with integrations disabled. Both use CPU/GPU time, memory and electricity. Mermaide never calls a model pull/download endpoint or uploads results. Ollama cloud-backed models are excluded.

Ollama users can reopen recommendations before the loaded lease expires to see saved throughput. LM Studio shows reported throughput and TTFT at completion with Unknown provenance. Hardware, runtime, provider settings, model content, catalog metadata, quantization, context or backend changes invalidate the corresponding identity. A change during the run refuses its result. Failed and OOM runs store no successful fit or speed. CI-owned and storage-maintenance Cores cannot calibrate.

The local service retains at most 256 versioned metric records under the Core data directory's `local-models/<workspace-hash>/measurements.json`. It stores no prompt or generated text. Hardware IDs hash the OS host identity with a private profile ID; raw host IDs are not returned or saved. If the OS identity is unavailable, measured-here evidence expires when Core restarts. These machine-local files are outside portable conversation backups. Stop the owning Core before moving or manually removing them.

## Add catalog quantization metadata

The bundled candidates include Qwen2.5 Coder 1.5B and 7B in Ollama's Q4_K_M quantization. Rounded weight sizes come from the official [1.5B](https://ollama.com/library/qwen2.5-coder:1.5b) and [7B](https://ollama.com/library/qwen2.5-coder:7b) pages. KV bytes per token are derived as `2 × layers × KV heads × head dimension × 2 bytes`, using Qwen's [1.5B configuration](https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct/blob/main/config.json) and [7B configuration](https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct/blob/main/config.json). An installed artifact larger than the catalog estimate raises the weight allowance.

Add reviewed facts for another local model in your existing `models.yaml` override:

```yaml
version: 1
models:
  ollama/your-installed-model:tag:
    local: true
    contextWindow: 32768
    localModel:
      parametersBillions: 7
      quantizations:
        - name: Q4_K_M
          weightBytes: 4700000000
          kvBytesPerToken: 57344
```

Replace every example value with the selected model's actual metadata. The model ID must match the local runtime name after the provider prefix. This file does not install a model. Entries without quantization facts remain visible as unknown, and a different installed quantization cannot satisfy calibration admission.

Hardware probes are bounded native queries. macOS reads Apple displays/unified memory; optional NVIDIA queries read dedicated total/free VRAM on Linux and Windows. Unsupported or unavailable accelerators stay unknown. Linux/Windows execution, actual model quality/performance, thermal behavior and manual assistive-technology use require separate evidence. Local fixture checks use synthetic peers and do not establish real-model speed.

Runtime claims rely on the configured local service's API metadata, not software attestation. AMD/ROCm discovery and measurement importing are not implemented. Calibration has no interactive Stop control after consent; the request is bounded and Core shutdown cancels its transport.
