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
//  permanent.
//
exports.DefaultNsidPrefix = 'nexus.cyberspace.dev';
exports.PostCollection = 'app.bsky.feed.post';

exports.recordTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    listing: `${nsidPrefix}.leaf.listing`,
    status: `${nsidPrefix}.leaf.status`,
});

//  The board's art, as assets (assets spec §3): each piece, a catalogue of
//  them, and the board's view
exports.assetTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    item: `${nsidPrefix}.asset.item`,
    catalogue: `${nsidPrefix}.asset.catalogue`,
    view: `${nsidPrefix}.asset.view`,
});

//  The board's live objects (compute spec; build spec of the live object
//  slice, §3): each a record of its own, naming a program and its input
exports.objectTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    object: `${nsidPrefix}.object`,
});

//  The board's rooms, which a hub may host as places of its own (the hub's
//  build_board_places.md): each a record of its own
exports.placeTypes = (nsidPrefix = exports.DefaultNsidPrefix) => ({
    place: `${nsidPrefix}.world.place`,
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
        'blob:*/*': 'files for its art',
    };
    if (!words[scope] && scope.startsWith('include:')) {
        return 'its listing, status, art, live objects and rooms';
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
