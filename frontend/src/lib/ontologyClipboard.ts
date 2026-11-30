import type { OntologyEntity, OntologyModel, OntologyRelationship } from './api/ontologiesApi'

const clipboardFormat = 'migration-studio/ontology-graph@1'

function relationshipEndpoint(relationship: OntologyRelationship, side: 'source' | 'target', entities: OntologyEntity[]) {
  const keys = [relationship[`${side}_entity_id`], relationship[`${side}_entity_name`], relationship[`${side}_entity`]]
  for (const key of keys) {
    if (!key) continue
    const entity = entities.find((item) => item.entity_id === key || item.name.toLowerCase() === key.toLowerCase())
    if (entity) return entity
  }
}

export function copyOntologySelection(ontology: OntologyModel, ids: string[]) {
  const selected = new Set(ids)
  const entities = ontology.entities.filter((item, index) => selected.has(item.entity_id || String(index)))
  const relationships = ontology.relationships.filter((relationship) =>
    relationshipEndpoint(relationship, 'source', entities) && relationshipEndpoint(relationship, 'target', entities))
  return entities.length ? JSON.stringify({ format: clipboardFormat, entities, relationships }) : ''
}

export function pasteOntologySelection(text: string, ontology: OntologyModel, origin: { x: number; y: number }) {
  if (text.length > 2_000_000) return null
  let payload
  try { payload = JSON.parse(text) } catch { return null }
  if (payload?.format !== clipboardFormat || !Array.isArray(payload.entities) || !Array.isArray(payload.relationships)
    || !payload.entities.length || payload.entities.length > 500 || payload.relationships.length > 2000) return null
  const originals = payload.entities as OntologyEntity[]
  if (!originals.every((entity) => entity && typeof entity.name === 'string' && entity.name.trim()
    && Array.isArray(entity.attributes) && entity.attributes.every((attribute) =>
      attribute && typeof attribute.name === 'string' && typeof attribute.datatype === 'string'))) return null
  if (!payload.relationships.every((relationship: OntologyRelationship) => relationship && ['source', 'target'].every((side) =>
    ['_entity_id', '_entity_name', '_entity'].every((suffix) =>
      relationship[`${side}${suffix}` as keyof OntologyRelationship] == null ||
      typeof relationship[`${side}${suffix}` as keyof OntologyRelationship] === 'string')))) return null

  const entityNames = new Set(ontology.entities.map((entity) => entity.name.toLowerCase()))
  const relationNames = new Set(ontology.relationships.flatMap((relationship) => relationship.name ? [relationship.name.toLowerCase()] : []))
  function uniqueName(name: string, names: Set<string>) {
    let result = name
    for (let index = 2; names.has(result.toLowerCase()); index++) result = `${name} ${index}`
    names.add(result.toLowerCase())
    return result
  }
  const positions = originals.map((entity, index) => ({
    x: Number.isFinite(entity.position?.x) ? entity.position!.x : (index % 4) * 308,
    y: Number.isFinite(entity.position?.y) ? entity.position!.y : Math.floor(index / 4) * 112,
  }))
  const minX = Math.min(...positions.map(({ x }) => x))
  const minY = Math.min(...positions.map(({ y }) => y))
  const clones = new Map<OntologyEntity, OntologyEntity>()
  originals.forEach((entity, index) => {
    const name = uniqueName(entity.name.trim(), entityNames)
    clones.set(entity, {
      ...entity,
      name,
      label: name === entity.name ? entity.label : name,
      entity_id: `ent-${crypto.randomUUID()}`,
      attributes: entity.attributes.map((attribute) => ({ ...attribute, attribute_id: `attr-${crypto.randomUUID()}` })),
      position: { x: Math.max(0, origin.x + positions[index].x - minX), y: Math.max(0, origin.y + positions[index].y - minY) },
    })
  })
  const entities = [...clones.values()]
  for (const entity of entities) {
    for (const attribute of entity.attributes) {
      const reference = attribute.foreign_key_target
      if (typeof reference !== 'string') continue
      for (const [original, clone] of clones) {
        const old = [original.entity_id, original.name].find((key) =>
          key && (reference === key || reference.startsWith(`${key}.`)))
        if (!old) continue
        const replacement = old === original.entity_id ? clone.entity_id : clone.name
        attribute.foreign_key_target = replacement + reference.slice(old.length)
        break
      }
    }
  }
  const relationships = (payload.relationships as OntologyRelationship[]).flatMap((relationship) => {
    const originalSource = relationshipEndpoint(relationship, 'source', originals)
    const originalTarget = relationshipEndpoint(relationship, 'target', originals)
    const source = originalSource && clones.get(originalSource)
    const target = originalTarget && clones.get(originalTarget)
    if (!source || !target) return []
    return [{
      ...relationship,
      relationship_id: `rel-${crypto.randomUUID()}`,
      name: uniqueName(typeof relationship.name === 'string' && relationship.name ? relationship.name : `${source.name}_${target.name}`, relationNames),
      source_entity_id: source.entity_id, source_entity: source.name, source_entity_name: source.name,
      target_entity_id: target.entity_id, target_entity: target.name, target_entity_name: target.name,
    }]
  })
  return { entities, relationships }
}
