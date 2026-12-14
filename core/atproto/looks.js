/* jslint node: true */
'use strict';

//
//  The board's own looks (the hub's build_board_manifest.md decision 12):
//  files a hub wears for the board in place of its own defaults, slot by
//  slot, such as its door where it stands in a hub place, or the look of
//  its members (the "person" slot, decision 13). Each is listed in the
//  board's manifest (manifest.js) for "slot:<name>", served by the board,
//  and checked again by the hub, which may still decline it.
//
//  atProto.publishing.looks: { "door": "/path/door.glb", "person":
//  "/path/figure.glb", "floor": "/path/tiles.png", "sound":
//  "/path/hum.ogg" }, paths absolute or relative to the board's directory.
//
//  A slot may have a file for each level it's made for (the hub's
//  build_asset_levels.md, decisions 3 and 6): { "door": { "3d":
//  "/path/door.glb", "3d-low": { "path": "/path/door-low.glb", "made":
//  "checked" } } }. 3d is a model's one full version; 3d-low a lighter one
//  made by hand for phones and standalone headsets, drawn there in place
//  of the full one cut down. made: "hand" (by a person, as a path alone
//  says) or "checked" (drafted by a tool and looked over). A path alone is
//  its kind's usual level: a model 3d, a floor's or a wall's picture 3d,
//  any other picture the map's. A sound has no level.
//
//  Beside the levels, a look's credit, as its licence asks (the same as a
//  room's modelCredit): { "door": { "3d": "/path/door.glb", "credit": {
//  "text": "Doors by Ana", "url": "https://...", "licence": "CC-BY-4.0",
//  "licenceUrl": "https://..." } } }, listed with each of its files.
//
const Log = require('../logger').log;

const _ = require('lodash');

exports.Slots = {
    room: 'model',
    floor: 'picture',
    wall: 'picture',
    door: 'model',
    gate: 'model',
    portal: 'model',
    board: 'model',
    person: 'model',
    mob: 'model',
    object: 'model',
    sound: 'sound',
};
//  an object of one type: "object:<type>"
const ObjectTypeRe = /^object:[a-z][a-z0-9-]{0,63}$/;
exports.PictureMaxBytes = 2 * 1024 * 1024;
//  the levels a file of each kind may be made for
exports.LevelsFor = {
    model: ['3d-low', '3d'],
    picture: ['map', '3d-low', '3d'],
    sound: [],
};
exports.Mades = ['hand', 'checked'];
exports.lookFiles = lookFiles;
exports.kindOf = kindOf;

const PngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

//  The kind of file a slot takes, or null when it isn't one
function kindOf(slot) {
    if (_.isString(slot) && ObjectTypeRe.test(slot)) {
        return 'model';
    }
    return Object.prototype.hasOwnProperty.call(exports.Slots, slot)
        ? exports.Slots[slot]
        : null;
}

//  A picture's media type by its first bytes: PNG or JPEG, else null
function pictureType(body) {
    if (
        body.length > PngSignature.length &&
        0 === body.compare(PngSignature, 0, PngSignature.length, 0, PngSignature.length)
    ) {
        return 'image/png';
    }
    return body.length > 3 && 0xff === body[0] && 0xd8 === body[1] && 0xff === body[2]
        ? 'image/jpeg'
        : null;
}

//
//  The looks the sysop lists, read and checked: cb({ files, refused }),
//  |files| entries for the manifest ({ sha256, size, kind, mediaType,
//  for: "slot:<name>", path }) and |refused| what can't be listed and why
//  ([ { entry, reason } ]), logged too
//
function lookFiles(config, cb) {
    const Assets = require('./assets');
    const Places = require('./places');
    const given = _.get(config, 'atProto.publishing.looks', {});
    const files = [];
    const refused = [];
    const refuse = (entry, reason) => {
        Log.warn(
            { entry, reason },
            'atProto.publishing.looks: a look cannot be published'
        );
        refused.push({ entry, reason });
    };
    if (!_.isPlainObject(given)) {
        refuse(
            'looks',
            'atProto.publishing.looks is { "door": "/path/door.glb", ... }, by slot'
        );
        return setImmediate(() => cb({ files, refused }));
    }
    //  each slot's files: a path alone, or one for each level
    const wanted = [];
    for (const slot of Object.keys(given)) {
        const kind = kindOf(slot);
        if (!kind) {
            refuse(
                slot,
                `"${slot}" isn't a slot: one of ${Object.keys(exports.Slots).join(', ')}, or object:<type>`
            );
            continue;
        }
        const value = given[slot];
        if (_.isString(value)) {
            wanted.push({ slot, kind, path: value });
            continue;
        }
        if (!_.isPlainObject(value) || _.isEmpty(_.omit(value, 'credit'))) {
            refuse(
                slot,
                'its look is a path to a file, or { "LEVEL": path } for each level'
            );
            continue;
        }
        let credit;
        if (undefined !== value.credit) {
            credit = Places.creditOf(value.credit);
            if (!credit) {
                refuse(
                    slot,
                    'its "credit" is { "text": "Doors by Ana", "url": "https://...", "licence": "CC-BY-4.0", "licenceUrl": "https://..." }: the text needed, the links https'
                );
                continue;
            }
        }
        for (const level of Object.keys(value).filter(k => 'credit' !== k)) {
            const at = value[level];
            const entry = `${slot} ${level}`;
            if (!exports.LevelsFor[kind].includes(level)) {
                refuse(
                    entry,
                    exports.LevelsFor[kind].length
                        ? `a ${kind} is made for one of ${exports.LevelsFor[kind].join(', ')}`
                        : `a ${kind} has no level: give its path alone`
                );
                continue;
            }
            const path = _.isPlainObject(at) ? at.path : at;
            const made = _.isPlainObject(at) ? at.made : undefined;
            if (undefined !== made && !exports.Mades.includes(made)) {
                refuse(entry, 'how it was made ("made") is "hand" or "checked"');
                continue;
            }
            wanted.push({ slot, kind, path, level, made, credit });
        }
    }
    const next = i => {
        if (i >= wanted.length) {
            return cb({ files, refused });
        }
        const { slot, kind, path, level, made, credit } = wanted[i];
        const entry = level ? `${slot} ${level}` : slot;
        if (!_.isString(path) || !path.trim()) {
            refuse(entry, 'its look is a path to a file');
            return next(i + 1);
        }
        const what = `${entry} look`;
        const [mediaType, maxBytes, limit] =
            'model' === kind
                ? [
                      'model/gltf-binary',
                      Assets.modelMaxBytes(config),
                      'atProto.publishing.models.maxBytes',
                  ]
                : 'sound' === kind
                  ? ['audio/ogg', Places.SoundMaxBytes, 'the most hubs take for a sound']
                  : [
                        'application/octet-stream',
                        exports.PictureMaxBytes,
                        'the most hubs take for a picture',
                    ];
        return Assets.readFile(
            path.trim(),
            what,
            mediaType,
            maxBytes,
            (problem, file) => {
                if (problem) {
                    refuse(
                        entry,
                        problem.missing
                            ? `${problem.missing} isn't there`
                            : problem.reason
                    );
                    return next(i + 1);
                }
                let reason = null;
                let type = mediaType;
                if ('model' === kind) {
                    reason = Assets.glbProblem(file.body);
                } else if ('sound' === kind) {
                    reason = Places.isOggAudio(file.body)
                        ? null
                        : 'it is not Ogg Vorbis or Opus';
                } else {
                    type = pictureType(file.body);
                    reason = type ? null : 'it is not a PNG or JPEG picture';
                }
                if (reason) {
                    refuse(entry, reason);
                    return next(i + 1);
                }
                files.push({
                    sha256: file.sha256,
                    size: file.size,
                    kind,
                    mediaType: type,
                    for: `slot:${slot}`,
                    path: file.path,
                    ...(level ? { level } : {}),
                    ...(made ? { made } : {}),
                    ...(credit ? { credit } : {}),
                });
                return next(i + 1);
            },
            limit
        );
    };
    return next(0);
}
