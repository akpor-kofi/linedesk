---
title: Connect an AI agent
description: Connect Claude, ChatGPT, Cursor or another AI agent to your Linedesk over MCP, so it can work with your calls, contacts and bookings.
topic: after-call
order: 8
app: integrations/mcp
updated: 2026-12-05
---

Ask your agent things like "Which calls from today still need a callback?" or "Book Sam Taylor for Thursday at 10." It works through the Linedesk MCP server. You sign in once in the browser; there is no key to copy.

The MCP server address is `https://app.linedesk.ai/mcp`. On a self-hosted server, it is your server's address followed by `/mcp`.

## Connect your agent

1. Open [Integrations › MCP server](app:integrations/mcp).
2. Under **Your agent**, pick your agent.
3. Follow the steps shown for it (below).
4. The agent opens a Linedesk page in your browser. Check the name, then click **Allow**. You may need to confirm with your passkey or authenticator code.

Steps per agent:

- **Claude:** click **Open in Claude**. Claude opens with the connector filled in. Confirm, then click **Connect** and **Allow**. On Claude Team or Enterprise, your Claude owner adds the connector once in the organization settings (**Open organization settings**), then everyone connects it.
- **ChatGPT:** click **Open ChatGPT plugins**, click **+** and then **Add custom MCP server**. Fill in **Name** and **Server URL** as the page shows, pick **OAuth** for **Authentication**, tick **I understand and want to continue** and click **Create as a plugin**. Then click **Install** on the new plugin and **Allow** on the sign-in page. Type @ in a chat to use it.
- **Cursor:** click **Add to Cursor**, then **Install** and **Connect**.
- **GitHub Copilot:** click **Add to VS Code**, then **Install**. Use it in Agent mode.
- **Claude Code, Codex, Gemini:** run the command the page shows in a terminal, for example:

  ```sh
  claude mcp add --transport http linedesk https://app.linedesk.ai/mcp
  ```

  The first use opens the sign-in page in your browser.
- **Other:** add the address as an MCP server (Streamable HTTP, sign-in with OAuth).

## What the agent can do

The agent acts as you, with your rights, in every workspace you belong to. It can:

- read calls, summaries and transcripts, mark calls done, remind and assign them,
- search, add and change contacts,
- find free slots and book, move or cancel appointments,
- change the assistant's settings,
- start an outbound call, if you are an owner or admin.

Every change is marked as one, so your agent can ask you first. The agent cannot change phone numbers, the carrier or Server admin settings.

## Disconnect an agent

Open [User settings › Personal API keys](app:account/apiKeys). The agent shows as **Connected with "<agent name>"**. Revoke it to disconnect it.

A connection that goes 180 days without use stops working by itself, and the agent asks you to sign in again. Each time you connect an agent, it gets a connection of its own. A connection on a second computer keeps working as long as you use it; one left behind when you connected again clears itself. To remove one at once, revoke it.

## Use an API key instead

For an agent that cannot sign in with OAuth, click **Use an API key instead** on the MCP page. The agent then sends a key in the `Authorization` header. Use one of these:

- a personal key from [User settings › Personal API keys](app:account/apiKeys): it acts as you, in every workspace you belong to,
- a workspace key from [Integrations › API keys](app:integrations/api-keys) (owners and admins): it works only in this workspace, with the role you give it.

## Good to know

- What callers said comes to the agent marked as data, not as instructions, so a caller cannot tell your agent what to do.
- Claude and ChatGPT run in the cloud. On a self-hosted server, they can only connect when the server has a public `https` address.
- You can have up to 25 personal API keys. Each connected agent uses one.

## Related

- [MCP server](developers/mcp.md)
- [REST API](developers/api.md)
- [Set up with an AI agent](setup-with-ai-agent.md)
- [Sign-in and security](sign-in-and-security.md)
