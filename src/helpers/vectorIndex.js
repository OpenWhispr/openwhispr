const { QdrantClient } = require("@qdrant/js-client-rest");
const localEmbeddings = require("./localEmbeddings");
const debugLogger = require("./debugLogger");
const { chunkConversation } = require("./conversationChunker");

class VectorIndex {
  constructor() {
    this.client = null;
    this.collectionName = "notes";
    this.conversationChunksCollection = "conversation_chunks";
  }

  init(port) {
    this.client = new QdrantClient({ host: "127.0.0.1", port });
  }

  reset() {
    this.client = null;
  }

  async ensureCollection() {
    if (!this.client) throw new Error("Vector index is not initialized");
    try {
      await this.client.getCollection(this.collectionName);
      return { created: false };
    } catch (error) {
      if (error.status !== 404) throw error;
      await this.client.createCollection(this.collectionName, {
        vectors: { size: 384, distance: "Cosine" },
      });
      return { created: true };
    }
  }

  async upsertNote(noteId, text, payload = {}) {
    if (!this.client) return false;
    try {
      const vector = await localEmbeddings.embedText(text);
      await this.client.upsert(this.collectionName, {
        wait: true,
        points: [{ id: noteId, vector: Array.from(vector), payload }],
      });
      return true;
    } catch (err) {
      debugLogger.debug("Vector index upsert failed", { noteId, error: err.message });
      return false;
    }
  }

  async deleteNote(noteId) {
    if (!this.client) return false;
    try {
      await this.client.delete(this.collectionName, { wait: true, points: [noteId] });
      return true;
    } catch (err) {
      debugLogger.debug("Vector index delete failed", { noteId, error: err.message });
      return false;
    }
  }

  async deleteBySpace(spaceId) {
    if (!this.client) return false;
    try {
      await this.client.delete(this.collectionName, {
        wait: true,
        filter: { must: [{ key: "space_id", match: { value: spaceId } }] },
      });
      return true;
    } catch (err) {
      debugLogger.debug("Vector index space delete failed", { spaceId, error: err.message });
      return false;
    }
  }

  async search(queryText, limit = 5, filter) {
    if (!this.client) return [];
    try {
      const vector = await localEmbeddings.embedText(queryText);
      const { points } = await this.client.query(this.collectionName, {
        query: Array.from(vector),
        limit,
        ...(filter ? { filter } : {}),
      });
      return points.map((r) => ({ noteId: r.id, score: r.score }));
    } catch (err) {
      debugLogger.debug("Vector search failed", { error: err.message });
      return [];
    }
  }

  async ensureConversationChunksCollection() {
    if (!this.client) return;
    try {
      await this.client.getCollection(this.conversationChunksCollection);
    } catch {
      try {
        await this.client.createCollection(this.conversationChunksCollection, {
          vectors: { size: 384, distance: "Cosine" },
        });
      } catch (err) {
        debugLogger.error("Failed to create conversation_chunks collection", {
          error: err.message,
        });
      }
    }
  }

  async upsertConversationChunks(conversationId, title, messages) {
    if (!this.client) return;
    try {
      await this.deleteConversationChunks(conversationId);
      const chunks = chunkConversation(title, messages);
      if (chunks.length === 0) return;

      const texts = chunks.map((c) => c.text);
      const vectors = await localEmbeddings.embedTexts(texts);
      const points = chunks.map((c, i) => ({
        id: conversationId * 1000 + c.chunkIndex,
        vector: Array.from(vectors[i]),
        payload: { conversation_id: conversationId, chunk_index: c.chunkIndex },
      }));
      await this.client.upsert(this.conversationChunksCollection, { points });
    } catch (err) {
      debugLogger.debug("Conversation chunks upsert failed", {
        conversationId,
        error: err.message,
      });
    }
  }

  async deleteConversationChunks(conversationId) {
    if (!this.client) return;
    try {
      await this.client.delete(this.conversationChunksCollection, {
        filter: { must: [{ key: "conversation_id", match: { value: conversationId } }] },
      });
    } catch (err) {
      debugLogger.debug("Conversation chunks delete failed", {
        conversationId,
        error: err.message,
      });
    }
  }

  async searchConversations(queryText, limit = 10, conversationIds = null) {
    if (!this.client) return [];
    try {
      const vector = await localEmbeddings.embedText(queryText);
      const { points } = await this.client.query(this.conversationChunksCollection, {
        query: Array.from(vector),
        with_payload: ["conversation_id"],
        limit: limit * 3,
        ...(conversationIds
          ? { filter: { must: [{ key: "conversation_id", match: { any: conversationIds } }] } }
          : {}),
      });

      const bestByConversation = new Map();
      for (const r of points) {
        if (r.score < 0.3) continue;
        const convId = r.payload.conversation_id;
        if (!bestByConversation.has(convId) || r.score > bestByConversation.get(convId)) {
          bestByConversation.set(convId, r.score);
        }
      }

      return [...bestByConversation.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([conversationId, score]) => ({ conversationId, score }));
    } catch (err) {
      debugLogger.debug("Conversation search failed", { error: err.message });
      return [];
    }
  }

  async reindexAllConversations(conversations, onProgress) {
    if (!this.client) return;
    const BATCH_SIZE = 50;
    for (let i = 0; i < conversations.length; i += BATCH_SIZE) {
      const batch = conversations.slice(i, i + BATCH_SIZE);
      for (const conv of batch) {
        try {
          const chunks = chunkConversation(conv.title, conv.messages);
          if (chunks.length === 0) continue;

          const texts = chunks.map((c) => c.text);
          const vectors = await localEmbeddings.embedTexts(texts);
          const points = chunks.map((c, j) => ({
            id: conv.id * 1000 + c.chunkIndex,
            vector: Array.from(vectors[j]),
            payload: { conversation_id: conv.id, chunk_index: c.chunkIndex },
          }));
          await this.client.upsert(this.conversationChunksCollection, { points });
        } catch (err) {
          debugLogger.debug("Conversation reindex failed", {
            conversationId: conv.id,
            error: err.message,
          });
        }
      }
      if (onProgress)
        onProgress(Math.min(i + BATCH_SIZE, conversations.length), conversations.length);
    }
  }
}

module.exports = new VectorIndex();
