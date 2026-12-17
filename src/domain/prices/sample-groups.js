const maxNodes = 20 //the Stellar signer limit; keeps the number of groups (at most 167,960) small

/**
 * Count the set bits of a mask.
 * @param {number} mask - the set of nodes
 * @return {number}
 */
function bitCount(mask) {
    let count = 0
    for (; mask; mask &= mask - 1) {
        count++
    }
    return count
}

/**
 * The bit of a node in a mask. The first public key gets the highest bit, so of two masks the larger one is the
 * group whose public keys sort first.
 * @param {number} index - position of the node in pubkey order
 * @param {number} nodesCount - nodes in the cluster
 * @return {number}
 */
function nodeBit(index, nodesCount) {
    return 1 << (nodesCount - 1 - index)
}

/**
 * Every mask of `size` bits among `nodesCount` bits (Gosper's hack).
 * @param {number} nodesCount - nodes in the cluster
 * @param {number} size - bits per mask
 * @yields {number} the next mask
 */
function* groupsOf(nodesCount, size) {
    const limit = 1 << nodesCount
    let x = (1 << size) - 1
    while (x < limit) {
        yield x
        const lowest = x & -x
        const ripple = x + lowest
        x = (((ripple ^ x) >>> 2) / lowest) | ripple
    }
}

/**
 * Choose the group of nodes of `majority` size that shares the most samples. Ties go to the group whose shared
 * samples are held by more nodes, then to the group whose public keys sort first, so the result does not depend on
 * the order of the entries.
 * @param {Map<number, number>} counts - agreeing set (one bit per node) -> number of samples with exactly that set
 * @param {number} nodesCount - nodes in the cluster, at most 20
 * @param {number} majority - size of a group
 * @return {{group: number, shared: number, holders: number}|null} null when no group shares a sample
 */
function chooseGroup(counts, nodesCount, majority) {
    if (nodesCount > maxNodes)
        throw new Error(`A price round supports at most ${maxNodes} nodes, the cluster has ${nodesCount}`)
    if (majority < 1 || majority > nodesCount)
        return null
    //a set smaller than a group, or without samples, can neither share nor hold anything
    //two flat arrays: the inner loop runs once per group and entry, so it must stay cheap
    const sets = new Int32Array(counts.size)
    const amounts = new Float64Array(counts.size)
    let size = 0
    for (const [set, count] of counts) {
        if (count > 0 && bitCount(set) >= majority) {
            sets[size] = set
            amounts[size++] = count
        }
    }
    let best = null
    let bestHolderCount = 0
    for (const group of groupsOf(nodesCount, majority)) {
        let shared = 0
        let holders = -1
        for (let i = 0; i < size; i++) {
            const set = sets[i]
            if ((set & group) === group) {
                shared += amounts[i]
                holders &= set
            }
        }
        if (!shared)
            continue
        const holderCount = bitCount(holders)
        if (!best || shared > best.shared ||
            (shared === best.shared && (holderCount > bestHolderCount ||
                (holderCount === bestHolderCount && group > best.group)))) {
            best = {group, shared, holders}
            bestHolderCount = holderCount
        }
    }
    return best
}

module.exports = {chooseGroup, nodeBit, maxNodes}
