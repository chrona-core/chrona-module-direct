# Direct Model API

Direct connects Chrona Chat to an OpenAI-compatible Chat Completions endpoint. Set the API key, model ID, and optional base URL in Provider settings, then use **Test connection**. You can use HTTPS or a loopback HTTP endpoint.

Replies stream by default. Enable **Return replies all at once** if your API rejects the streaming options. Enable **Image input** or **Reasoning effort** for a model that supports the corresponding API field. Image turns preserve their attachments in private conversation history so the model receives that context in later turns.

Text submitted while a reply is generating waits for that reply, then goes to the model in a new request within the same Chrona run. Stopping the run cancels the active request and clears its pending follow-ups.

Run the offline loopback test with `bun test provider.bun.test.ts`.
