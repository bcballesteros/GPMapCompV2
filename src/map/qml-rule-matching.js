import { properties } from './symbology-common.js';

// Each rule retains its position in the original tree. Index reachable rules
// by one equality and check any remaining ancestor conditions on candidates.
export function compileQmlRuleTree(tree) {
    const entries = [];
    const fields = new Set();
    const byField = new Map();
    const unconditional = [];
    const visit = (rule, parent, inherited, reachable, active, depth) => {
        const conditions = new Map(inherited);
        if (rule.condition) {
            const { field, value } = rule.condition;
            fields.add(field);
            if (conditions.has(field) && conditions.get(field) !== value) reachable = false;
            conditions.set(field, value);
        }
        active &&= rule.enabled;
        const entry = { rule, parentId: parent?.id ?? null, depth, reachable, active, order: entries.length };
        entries.push(entry);
        if (reachable && active) {
            const ancestors = [...conditions];
            if (!ancestors.length) unconditional.push(entry);
            else {
                const [field, value] = ancestors.pop();
                if (!byField.has(field)) byField.set(field, new Map());
                const byValue = byField.get(field);
                if (!byValue.has(value)) byValue.set(value, []);
                byValue.get(value).push({ entry, ancestors });
            }
        }
        for (const child of rule.children) visit(child, rule, conditions, reachable, active, depth + 1);
    };
    for (const rule of tree.children) visit(rule, null, new Map(), true, true, 0);

    const match = read => {
        const matched = unconditional.slice();
        for (const [field, values] of byField) {
            const candidates = values.get(read(field));
            if (!candidates) continue;
            for (const { entry, ancestors } of candidates) {
                if (ancestors.every(([name, value]) => read(name) === value)) matched.push(entry);
            }
        }
        // The tree traversal already orders any single lookup bucket.
        if (byField.size + Number(unconditional.length > 0) > 1) matched.sort((a, b) => a.order - b.order);
        return matched;
    };
    return { entries, fields, match };
}

export function prepareQmlRuleTree(record, parsed) {
    const ruleTree = structuredClone(parsed.ruleTree);
    const { entries, fields, match } = compileQmlRuleTree(ruleTree);
    for (const { rule } of entries) rule.count = 0;
    const missingFields = new Set(fields);
    const features = record.source?.getFeatures?.() || record.features || [];
    let matchedFeatures = 0;
    for (const feature of features) {
        const props = properties(feature);
        const geometryField = feature?.getGeometryName?.();
        const read = field => field !== geometryField && Object.hasOwn(props, field) ? props[field] : undefined;
        for (const field of fields) {
            if (field === geometryField || !Object.hasOwn(props, field)) continue;
            missingFields.delete(field);
            if (props[field] != null && typeof props[field] !== 'string') {
                throw new Error(`QML rule field "${field}" must contain text values.`);
            }
        }
        let matchedSymbol = false;
        for (const { rule } of match(read)) {
            rule.count++;
            matchedSymbol ||= rule.symbolName !== null;
        }
        if (matchedSymbol) matchedFeatures++;
    }
    if (missingFields.size) {
        throw new Error(`QML rule field "${missingFields.values().next().value}" is missing. Use an existing text field.`);
    }
    return { ruleTree, report: { ruleCount: entries.length, matchedFeatures, unmatchedFeatures: features.length - matchedFeatures,
        unmatchedRules: entries.filter(({ rule }) => !rule.count).length } };
}
