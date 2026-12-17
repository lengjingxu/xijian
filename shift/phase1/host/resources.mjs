export function createResources() {
  const owners = new Map();
  function acquire(owner, names) {
    if (
      !names.length ||
      names.some(
        (name) =>
          !["camera", "microphone", "speaker"].includes(name) ||
          owners.has(name),
      )
    )
      return null;
    const lease = Symbol(owner);
    for (const name of names) owners.set(name, lease);
    return () => {
      for (const name of names)
        if (owners.get(name) === lease) owners.delete(name);
    };
  }
  function capture(read) {
    const release = acquire("local", ["camera"]);
    if (!release) return [];
    try {
      return read();
    } finally {
      release();
    }
  }
  return { capture, acquire };
}
