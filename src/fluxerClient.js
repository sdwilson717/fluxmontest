export class FluxerRestClient {
  constructor({ token, apiBase }) {
    this.token = token;
    this.apiBase = apiBase.replace(/\/+$/, "");
  }

  async request(method, path, body = null) {
    const res = await fetch(`${this.apiBase}${path}`, {
      method,
      headers: {
        Authorization: `Bot ${this.token}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Fluxer API ${method} ${path} failed (${res.status}): ${text}`);
    }
    if (res.status === 204) return null;
    return res.json();
  }

  sendMessage(channelId, payload) {
    const body = typeof payload === "string" ? { content: payload } : payload;
    return this.request("POST", `/channels/${channelId}/messages`, body);
  }

  editMessage(channelId, messageId, payload) {
    const body = typeof payload === "string" ? { content: payload } : payload;
    return this.request("PATCH", `/channels/${channelId}/messages/${messageId}`, body);
  }

  addReaction(channelId, messageId, emoji) {
    return this.request(
      "PUT",
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`
    );
  }
}