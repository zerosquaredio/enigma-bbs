/* jslint node: true */
'use strict';

//
//  Records under the final names (the hub's record_names.md §7) differ in
//  shape from the drafts where a Lexicon can't describe the draft: it has
//  no decimals, so distances and speeds are whole centimetres; no free
//  keys, so maps are lists of entries. (A type names what it follows as
//  |basedOn|, in assets.js.) Each function takes a record in its draft
//  shape and gives it in its final one. The hub's final_shapes.ts reads
//  them back.
//

const _ = require('lodash');

const cm = metres => Math.round(metres * 100);
const pairInCm = ([x, z]) => [cm(x), cm(z)];

//  A room: size and spots in centimetres, spots a list
exports.placeToFinal = record => {
    const out = { ...record };
    if (record.size) {
        out.size = pairInCm(record.size);
    }
    if (record.spots) {
        out.spots = Object.entries(record.spots).map(([spot, at]) => ({
            spot,
            at: pairInCm(at),
        }));
    }
    //  its furniture: where each stands, and how high, in centimetres
    if (record.furniture) {
        out.furniture = record.furniture.map(f =>
            _.omitBy(
                {
                    ...f,
                    at: pairInCm(f.at),
                    up: undefined === f.up ? undefined : cm(f.up),
                    turn: undefined === f.turn ? undefined : Math.round(f.turn),
                    seatTurning: f.seatTurning
                        ? f.seatTurning.map(Math.round)
                        : undefined,
                    seats: f.seats
                        ? f.seats.map(s =>
                              _.omitBy(
                                  {
                                      at: s.at.map(cm),
                                      facing:
                                          undefined === s.facing
                                              ? undefined
                                              : Math.round(s.facing),
                                      turning: s.turning
                                          ? s.turning.map(Math.round)
                                          : undefined,
                                  },
                                  _.isUndefined
                              )
                          )
                        : undefined,
                },
                _.isUndefined
            )
        );
    }
    return out;
};

//  A live object: who a list; a mob's speed in centimetres a second, and
//  roaming anywhere ["*"]
exports.objectToFinal = record => {
    const out = { ...record };
    if (record.who) {
        out.who = Object.entries(record.who).map(([action, sets]) => ({
            action,
            sets,
        }));
    }
    if (record.mob) {
        out.mob = { ...record.mob };
        if (_.isPlainObject(record.mob.speed)) {
            out.mob.speed = _.mapValues(record.mob.speed, v =>
                _.isFinite(v) ? cm(v) : v
            );
        }
        //  anywhere, as a list: ["*"]
        if ('any' === record.mob.roams) {
            out.mob.roams = ['*'];
        }
    }
    return out;
};
