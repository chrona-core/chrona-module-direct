# Direct Model API

Direct connects Chrona Chat to an OpenAI-compatible Chat Completions endpoint. Set the API key, model ID, and optional base URL in Provider settings, then use **Test connection**. You can use HTTPS or a loopback HTTP endpoint.

`module.config.ts` declares `model`, `baseUrl`, `images`, `reasoning` and `nonStreaming`. The API key stays in `direct_model_api` and is bound to the normalized service URL. Clear the key before changing services, then enter a key for the new URL. Re-enter any older key that has no URL binding.

Replies stream by default. Enable **Return replies all at once** if your API rejects the streaming options. Both modes keep the visible reply and each candidate's `finish_reason`. Truncated, filtered or interrupted replies stay in the transcript without becoming successful context. Visible reasoning is separate from the answer. Direct does not choose between multiple candidates for the next turn.

Enable **Image input** or **Reasoning effort** for a model that supports the corresponding API field. The listed effort levels are suggestions; Direct forwards the selected nonempty `thinking` value as `reasoning_effort`. Completed image turns retain their attachments in private conversation history for later turns.

Direct records follow-ups (text or enabled images) in the `receipts` database before acknowledging them and sends them in order after each successful reply. On failure or cancellation, check `status` with the original operation ID for each follow-up's position, input digest, state and error. `not_sent` means it did not leave the queue; `unknown` means delivery or completion cannot be confirmed. After an interruption Direct never automatically replays either.

With the Chrona SDK available in the sibling checkout, run the offline loopback test with `NODE_PATH="$PWD/../Chrona/node_modules" bun test provider.bun.test.ts`.
