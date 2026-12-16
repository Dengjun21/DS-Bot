// One error type for the plane, in its own module so the store, the search and
// the embedding layer can all throw it without importing each other.
export class KnowledgeError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'KnowledgeError'
    this.status = status
  }
}
