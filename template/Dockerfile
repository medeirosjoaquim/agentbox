FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git ripgrep \
 && rm -rf /var/lib/apt/lists/*

# Pinned: these CLIs and their ACP adapters change often.
RUN npm install -g \
      @anthropic-ai/claude-code@2.1.358 @agentclientprotocol/claude-agent-acp@0.120.1 \
      @openai/codex@0.180.0 @agentclientprotocol/codex-acp@2.18.0 \
      @moonshot-ai/kimi-code@2.11.1 \
      @earendil-works/pi-coding-agent@1.12.0 pi-acp@0.0.36 \
 && npm cache clean --force

RUN git config --global user.name agent && git config --global user.email agent@localhost

# Project tools and dependencies go in your own Dockerfile (FROM agentbox-base), see README.
WORKDIR /work
