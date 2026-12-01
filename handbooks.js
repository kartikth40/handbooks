/*
 * Handbook registry for the hub dashboard (index.html).
 *
 * To add a handbook:
 *   1. Put it in its own folder next to this file (copy backend-handbook/ as a template).
 *   2. In its data/manifest.js set a unique HB.id and HB.storagePrefix ('hb.<id>.').
 *   3. Add an entry below. `path` is the folder with a trailing slash.
 *
 * Chapter counts, priorities and progress are read from each handbook's own
 * manifest and localStorage, so nothing else needs updating here.
 * Use status: 'planned' (and no path) to show a placeholder card.
 */
window.HANDBOOKS = [
  {
    path: 'backend-handbook/',
    title: 'Backend Engineering',
    subtitle: 'SDE-2 interview handbook',
    description: 'Java 21, Spring Boot 3, PostgreSQL, MySQL, MongoDB, Redis, Kafka, distributed systems, security, Kubernetes, observability and system design, with a fintech focus.',
    tags: ['Java', 'Spring Boot', 'Kafka', 'Databases', 'System design'],
    accent: '#2563eb',
  },
];
