# mudareb-free-helpers

Gemini, OpenRouter (free models) and Groq write video ideas and score each other. Claude reads only the best ones.

It runs on the Cloudflare Workers Free plan. No keys are kept here. They go into the Worker's Settings, Variables and Secrets, as type Secret: `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `CEREBRAS_API_KEY`, and `SECRET_PATH`, the private part of the address.
