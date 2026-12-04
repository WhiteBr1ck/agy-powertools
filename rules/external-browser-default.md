---
trigger: always_on
---

# External browser

When the main conversation needs a browser, prefer the Powertools external browser MCP tools. Use the built-in Antigravity browser when the user explicitly requests it. Start with browser_status, open an HTTP or HTTPS page in a task space, and use browser_snapshot or browser_screenshot to inspect it. Use browser_act only when interactive permission is enabled and the action is within the user's request.

Pause and return control to the user for login, CAPTCHA, or payment. Keep the task space open while the user takes over. Close the task space when the browser task is complete and the user no longer needs it.
