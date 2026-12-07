/* jslint node: true */
'use strict';

//  The base AT Protocol OAuth scope. The BBS needs only proof of identity,
//  never permission to write to a member's repository, so nothing broader is
//  ever requested from members.
exports.OAuthScope = 'atproto';

//
//  The board's own account (core/atproto/publishing.js) writes its listing
//  and status records and posts announcements, so it asks for exactly
//  that: granular scopes, never transition:generic. Images (blob) are for
//  ANSI art posts.
//
//  Record types are named under |nsidPrefix| (atProto.publishing.nsidPrefix):
//  "nexus.cyberspace.dev" while the record shapes are drafts, the real
//  "nexus.cyberspace" once they are final, since published names are
//  permanent. On the final prefix each type has its final name (the hub's
//  record_names.md, decision 1), and a type still a draft keeps its draft
//  name; on any other prefix, every type is named under it as a draft.
//
exports.DefaultNsidPrefix = 'nexus.cyberspace';
exports.FinalNsidPrefix = 'nexus.cyberspace';
exports.DraftNsidPrefix = 'nexus.cyberspace.dev';
exports.PostCollection = 'app.bsky.feed.post';

exports.isFinal = nsidPrefix => exports.FinalNsidPrefix === nsidPrefix;

//  A type's name: |draft| under a draft prefix, |final| (or, while it is
//  still a draft, |draft| under the draft prefix) under the final one
function named(nsidPrefix, draft, final) {
    if (!exports.isFinal(nsidPrefix)) {
        return `${nsidPrefix}.${draft}`;
    }
    return final ? `${nsidPrefix}.${final}` : `${exports.DraftNsidPrefix}.${draft}`;
}

exports.recordTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    listing: named(nsidPrefix, 'leaf.listing', 'leaf.listing'),
    status: named(nsidPrefix, 'leaf.status', 'leaf.status'),
});

//  The board's art, as assets (assets spec §3): each piece, a catalogue of
//  them, and the board's view
exports.assetTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    item: named(nsidPrefix, 'asset.item', 'asset.item'),
    catalogue: named(nsidPrefix, 'asset.catalogue', 'asset.catalogue'),
    //  a draft until a view is built (record_names.md §5)
    view: named(nsidPrefix, 'asset.view', null),
});

//  The board's live objects (compute spec; build spec of the live object
//  slice, §3): each a record of its own, naming a program and its input
exports.objectTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    //  in the world group once final (record_names.md, decision 1)
    object: named(nsidPrefix, 'object', 'world.object'),
});

//  The board's rooms, which a hub may host as places of its own (the hub's
//  build_board_places.md): each a record of its own
exports.placeTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    place: named(nsidPrefix, 'world.place', 'world.place'),
});

//  The board's manifest (the hub's build_board_manifest.md): every file of
//  what it needs a hub to set up, by hash, which the hub fetches from the
//  board itself
exports.manifestTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    manifest: named(nsidPrefix, 'leaf.manifest', 'leaf.manifest'),
});

//
//  A permission set: a Lexicon (type permission-set) naming record types,
//  asked for as one permission, include:<its name>. It can only name types
//  under its own group (nexus.cyberspace.authBoard: nexus.cyberspace.*), and
//  types added to it later are allowed without connecting again.
//
const PermissionSetRe = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+\.[a-zA-Z][a-zA-Z0-9]*$/;
exports.isPermissionSet = name =>
    'string' === typeof name && name.length <= 253 && PermissionSetRe.test(name);

//  The group a permission set may name types in: its name less the last part
exports.permissionSetGroup = name => name.split('.').slice(0, -1).join('.');

//  The set a board asks for: the one configured, or on the final names
//  the framework's own
exports.FinalBoardSet = `${exports.FinalNsidPrefix}.authBoard`;
exports.boardPermissionSet = (nsidPrefix, configured) => {
    if (configured) {
        return configured;
    }
    return exports.isFinal(nsidPrefix) ? exports.FinalBoardSet : null;
};

//
//  What the board account is asked to allow. Permissions name record types
//  exactly, so adding one, or the record names becoming final, means every
//  board connects its account again: the list is meant to change rarely.
//  Files of any kind may be uploaded, as a file does nothing until one of
//  these records names it (ANSI art, pictures, and later models).
//
//  With |permissionSet| (atProto.publishing.permissionSet), the record types
//  are asked for as that set instead; posts and files, which a set can't
//  carry, beside it.
//
exports.boardScope = (nsidPrefix = exports.DefaultNsidPrefix, permissionSet = null) => {
    if (exports.isPermissionSet(permissionSet)) {
        return [
            exports.OAuthScope,
            `include:${permissionSet}`,
            `repo:${exports.PostCollection}`,
            'blob:*/*',
        ].join(' ');
    }
    const types = exports.recordTypes(nsidPrefix);
    const assets = exports.assetTypes(nsidPrefix);
    return [
        exports.OAuthScope,
        `repo:${types.listing}`,
        `repo:${types.status}`,
        `repo:${exports.PostCollection}`,
        `repo:${assets.item}`,
        `repo:${assets.catalogue}`,
        `repo:${exports.objectTypes(nsidPrefix).object}`,
        `repo:${exports.placeTypes(nsidPrefix).place}`,
        `repo:${exports.manifestTypes(nsidPrefix).manifest}`,
        'blob:*/*',
    ].join(' ');
};

//  A permission, in words, for the sysop
exports.permissionWords = (scope, nsidPrefix = exports.DefaultNsidPrefix) => {
    const types = exports.recordTypes(nsidPrefix);
    const assets = exports.assetTypes(nsidPrefix);
    const words = {
        [`repo:${types.listing}`]: 'its listing',
        [`repo:${types.status}`]: 'its status',
        [`repo:${exports.PostCollection}`]: 'posts',
        [`repo:${assets.item}`]: 'its art',
        [`repo:${assets.catalogue}`]: 'its art',
        [`repo:${assets.view}`]: 'its view',
        [`repo:${exports.objectTypes(nsidPrefix).object}`]: 'its live objects',
        [`repo:${exports.placeTypes(nsidPrefix).place}`]: 'its rooms',
        [`repo:${exports.manifestTypes(nsidPrefix).manifest}`]: 'its manifest',
        'blob:*/*': 'files for its art',
    };
    if (!words[scope] && scope.startsWith('include:')) {
        return 'its listing, status, art, live objects, rooms and manifest';
    }
    return words[scope] || scope;
};

exports.ClientModes = {
    //  Development: no public URL, hosted metadata, or keys required
    Loopback: 'loopback',
    //  Production: identified by its client metadata URL on the BBS's own
    //  public https:// address, and authenticates with a signing key
    Public: 'public',
};

//  Where the web server serves the OAuth redirect back to the BBS
exports.CallbackRoutePath = '/_enig/atproto/callback';

//  Public mode: the client metadata document (its URL is the client ID) and
//  the public half of the signing key
exports.ClientMetadataRoutePath = '/_enig/atproto/client-metadata.json';
exports.JwksRoutePath = '/_enig/atproto/jwks.json';

//  Public mode: the private signing key, kept in paths.security
exports.SigningKeyFile = 'atproto_oauth_key.json';
exports.SigningAlg = 'ES256';

//  Abandoned authorization requests are dropped after this long
exports.StateMaxAgeSeconds = 60 * 60;

//  What identity resolution reports for a handle that does not verify
exports.HandleInvalid = 'handle.invalid';
