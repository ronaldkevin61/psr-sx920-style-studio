"""Clean-room MIT binary codec for Yamaha SFF2 / SFF GE (and legacy SFF1) `.sty` files.

Implements exact framing using Python's ``struct`` module without GPL dependencies:
- ``MThd`` / ``MTrk`` (SMF Format 0, PPQ 1920, VLQ deltas, full running-status decode)
- ``CASM`` / ``CSEG`` / ``Sdec`` / ``Ctb2`` / ``Ctab`` (legacy read/write) / ``Cntt``
- ``OTSc`` (4 ``MTrk`` chunks for One Touch Setting presets 1..4)
- ``FNRc`` / ``FNRP`` (Music Finder / MDB metadata records)
"""

from __future__ import annotations

import struct
from typing import Optional

from app.models.schemas import (
    CANONICAL_CHANNEL_NAMES,
    CANONICAL_MUSICAL_SECTIONS,
    CTAB_NTT_RULES,
    GUITAR_NTT_RULES,
    STANDARD_NTT_RULES,
    XG_SYSTEM_ON_SYSEX,
    CASMRule,
    CASMSegment,
    ChannelSetup,
    CnttOverride,
    Ctb2Zone,
    MDBRecord,
    OTSPart,
    OTSPartName,
    OTSPreset,
    StyleDocument,
    StyleEvent,
    StyleSection,
    denom_to_smf_dd,
    ticks_per_bar,
)

_NTR_TO_BYTE: dict[str, int] = {
    "root-trans": 0,
    "root-fixed": 1,
    "guitar": 2,
}
_BYTE_TO_NTR: dict[int, str] = {v: k for k, v in _NTR_TO_BYTE.items()}

_STD_NTT_TO_BYTE: dict[str, int] = {name: idx for idx, name in enumerate(STANDARD_NTT_RULES)}
_BYTE_TO_STD_NTT: dict[int, str] = {idx: name for idx, name in enumerate(STANDARD_NTT_RULES)}

_GTR_NTT_TO_BYTE: dict[str, int] = {name: idx for idx, name in enumerate(GUITAR_NTT_RULES)}
_BYTE_TO_GTR_NTT: dict[int, str] = {idx: name for idx, name in enumerate(GUITAR_NTT_RULES)}

_CTAB_NTT_TO_BYTE: dict[str, int] = {name: idx for idx, name in enumerate(CTAB_NTT_RULES)}
_BYTE_TO_CTAB_NTT: dict[int, str] = {idx: name for idx, name in enumerate(CTAB_NTT_RULES)}

_RETRIGGER_TO_BYTE: dict[str, int] = {
    "stop": 0,
    "pitch-shift": 1,
    "pitch-shift-to-root": 2,
    "retrigger": 3,
    "retrigger-to-root": 4,
    "note-generator": 5,
}
_BYTE_TO_RETRIGGER: dict[int, str] = {v: k for k, v in _RETRIGGER_TO_BYTE.items()}

_OTS_PART_NAMES: tuple[OTSPartName, ...] = ("right1", "right2", "right3", "left")
_MUSICAL_SECTION_SET = set(CANONICAL_MUSICAL_SECTIONS)
_MUSICAL_SECTION_ORDER = {name: idx for idx, name in enumerate(CANONICAL_MUSICAL_SECTIONS)}

_SETUP_CC_ATTRS: dict[int, str] = {
    0: "msb",
    32: "lsb",
    7: "volume",
    10: "pan",
    11: "expression",
    91: "reverb",
    93: "chorus",
    94: "variation",
}


# ---------------------------------------------------------------------------
# Variable-length quantities (MIDI VLQ)
# ---------------------------------------------------------------------------


def encode_vlq(value: int) -> bytes:
    """Encode a non-negative integer as a MIDI variable-length quantity."""
    if value < 0:
        raise ValueError(f"VLQ value must be >= 0, got {value}")
    chunks = [value & 0x7F]
    value >>= 7
    while value:
        chunks.append((value & 0x7F) | 0x80)
        value >>= 7
    chunks.reverse()
    return bytes(chunks)


def decode_vlq(data: bytes, offset: int) -> tuple[int, int]:
    """Decode a MIDI variable-length quantity starting at ``offset``."""
    value = 0
    pos = offset
    length = len(data)
    for _ in range(5):
        if pos >= length:
            raise ValueError(f"Truncated VLQ at offset {offset}")
        byte = data[pos]
        pos += 1
        value = (value << 7) | (byte & 0x7F)
        if not (byte & 0x80):
            return value, pos
    raise ValueError(f"VLQ exceeds 5 bytes at offset {offset}")


# ---------------------------------------------------------------------------
# MIDI event binary encoding & decoding
# ---------------------------------------------------------------------------


def _normalize_sysex_payload(sysex_bytes: bytes) -> bytes:
    """Return raw SysEx payload without leading 0xF0 and guaranteed trailing 0xF7."""
    payload = sysex_bytes
    if payload.startswith(b"\xF0"):
        payload = payload[1:]
    if not payload.endswith(b"\xF7"):
        payload = payload + b"\xF7"
    return payload


def _encode_meta(meta_type: int, payload: bytes) -> bytes:
    return bytes([0xFF, meta_type]) + encode_vlq(len(payload)) + payload


def encode_midi_event(event: StyleEvent) -> bytes:
    """Serialize a single ``StyleEvent`` (without delta time) into SMF wire bytes."""
    et = event.event_type
    ch = (event.channel or 0) & 0x0F

    if et == "note_on":
        note = (event.note or 0) & 0x7F
        vel = (event.velocity if event.velocity is not None else 100) & 0x7F
        return bytes([0x90 | ch, note, vel])
    if et == "note_off":
        note = (event.note or 0) & 0x7F
        vel = (event.velocity or 0) & 0x7F
        return bytes([0x80 | ch, note, vel])
    if et == "poly_aftertouch":
        return bytes([0xA0 | ch, (event.note or 0) & 0x7F, (event.velocity or 0) & 0x7F])
    if et == "cc":
        return bytes([0xB0 | ch, (event.controller or 0) & 0x7F, (event.value or 0) & 0x7F])
    if et == "pc":
        return bytes([0xC0 | ch, (event.value or 0) & 0x7F])
    if et == "channel_pressure":
        return bytes([0xD0 | ch, (event.value or 0) & 0x7F])
    if et == "pitch_bend":
        raw = 8192 if event.value is None else event.value
        if not (0 <= raw <= 16383):
            raise ValueError(f"pitch_bend value out of range 0..16383: {raw}")
        lsb = raw & 0x7F
        msb = (raw >> 7) & 0x7F
        return bytes([0xE0 | ch, lsb, msb])
    if et == "sysex":
        payload = _normalize_sysex_payload(event.sysex_data or b"")
        return b"\xF0" + encode_vlq(len(payload)) + payload

    if et == "meta_sequence":
        raw = event.raw_data if event.raw_data is not None else struct.pack(">H", (event.value or 0) & 0xFFFF)
        return _encode_meta(0x00, raw)
    if et == "meta_text":
        return _encode_meta(0x01, (event.text or "").encode("utf-8"))
    if et == "meta_copyright":
        return _encode_meta(0x02, (event.text or "").encode("utf-8"))
    if et == "meta_track_name":
        return _encode_meta(0x03, (event.text or "").encode("utf-8"))
    if et == "meta_instrument":
        return _encode_meta(0x04, (event.text or "").encode("utf-8"))
    if et == "meta_lyric":
        return _encode_meta(0x05, (event.text or "").encode("utf-8"))
    if et == "meta_marker":
        return _encode_meta(0x06, (event.text or "").encode("utf-8"))
    if et == "meta_cue":
        return _encode_meta(0x07, (event.text or "").encode("utf-8"))
    if et == "meta_channel_prefix":
        return _encode_meta(0x20, bytes([(event.value or 0) & 0xFF]))
    if et == "meta_port":
        return _encode_meta(0x21, bytes([(event.value or 0) & 0xFF]))
    if et == "meta_tempo":
        us_per_qn = max(1, min(0xFFFFFF, int(event.value or 500_000)))
        return _encode_meta(0x51, us_per_qn.to_bytes(3, "big"))
    if et == "meta_smpte_offset":
        raw = event.raw_data if event.raw_data is not None else bytes(5)
        return _encode_meta(0x54, raw)
    if et == "meta_time_sig":
        num = event.time_sig_num or 4
        dd = denom_to_smf_dd(event.time_sig_denom or 4)
        cc = 24 if event.time_sig_cc is None else event.time_sig_cc
        bb = 8 if event.time_sig_bb is None else event.time_sig_bb
        return _encode_meta(0x58, bytes([num, dd, cc, bb]))
    if et == "meta_key_sig":
        sf = 0 if event.key_sig_sf is None else event.key_sig_sf
        mi = 0 if event.key_sig_mi is None else event.key_sig_mi
        return _encode_meta(0x59, struct.pack(">bB", sf, mi))
    if et == "meta_unknown":
        meta_type = 0x7F if event.meta_type is None else event.meta_type
        return _encode_meta(meta_type, event.raw_data or b"")

    raise ValueError(f"Unsupported event_type: {et!r}")


def _encode_mtrk(events_with_abs_tick: list[tuple[int, bytes]], eot_tick: int) -> bytes:
    """Build an ``MTrk`` chunk from ``(abs_tick, encoded_event_bytes)`` pairs plus EOT."""
    buf = bytearray()
    prev_tick = 0
    for tick, raw in events_with_abs_tick:
        delta = max(0, tick - prev_tick)
        buf.extend(encode_vlq(delta))
        buf.extend(raw)
        prev_tick = max(prev_tick, tick)

    eot_delta = max(0, eot_tick - prev_tick)
    buf.extend(encode_vlq(eot_delta))
    buf.extend(b"\xFF\x2F\x00")
    return b"MTrk" + struct.pack(">I", len(buf)) + bytes(buf)


def _decode_text_safe(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("latin-1")


def decode_mtrk_events(track_data: bytes) -> tuple[list[StyleEvent], int]:
    """Decode an ``MTrk`` body into ``(events_with_abs_tick, eot_tick)``.

    Handles full MIDI Running Status, SysEx (``0xF0`` and ``0xF7``), and all
    standard Meta events (preserving unknown meta payloads verbatim).
    """
    pos = 0
    end = len(track_data)
    abs_tick = 0
    running_status: Optional[int] = None
    events: list[StyleEvent] = []
    eot_tick = 0

    while pos < end:
        delta, pos = decode_vlq(track_data, pos)
        abs_tick += delta

        if pos >= end:
            raise ValueError("Unexpected end of MTrk data after delta time")

        first = track_data[pos]
        if first < 0x80:
            if running_status is None:
                raise ValueError(
                    f"Data byte 0x{first:02X} encountered with no active running status at offset {pos}"
                )
            status = running_status
        else:
            status = first
            pos += 1
            if 0x80 <= status <= 0xEF:
                running_status = status
            else:
                running_status = None

        if status == 0xFF:
            if pos >= end:
                raise ValueError(f"Truncated meta event type at offset {pos}")
            meta_type = track_data[pos]
            pos += 1
            meta_len, pos = decode_vlq(track_data, pos)
            if pos + meta_len > end:
                raise ValueError(
                    f"Truncated meta event 0x{meta_type:02X} payload (need {meta_len} bytes at {pos})"
                )
            payload = track_data[pos : pos + meta_len]
            pos += meta_len

            if meta_type == 0x2F:
                eot_tick = abs_tick
                break
            if meta_type == 0x00 and meta_len == 2:
                seq = struct.unpack(">H", payload)[0]
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_sequence", value=seq, raw_data=payload)
                )
            elif meta_type == 0x01:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_text", text=_decode_text_safe(payload))
                )
            elif meta_type == 0x02:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_copyright", text=_decode_text_safe(payload))
                )
            elif meta_type == 0x03:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_track_name", text=_decode_text_safe(payload))
                )
            elif meta_type == 0x04:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_instrument", text=_decode_text_safe(payload))
                )
            elif meta_type == 0x05:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_lyric", text=_decode_text_safe(payload))
                )
            elif meta_type == 0x06:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_marker", text=_decode_text_safe(payload))
                )
            elif meta_type == 0x07:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_cue", text=_decode_text_safe(payload))
                )
            elif meta_type == 0x20 and meta_len >= 1:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_channel_prefix", value=payload[0])
                )
            elif meta_type == 0x21 and meta_len >= 1:
                events.append(StyleEvent(tick=abs_tick, event_type="meta_port", value=payload[0]))
            elif meta_type == 0x51 and meta_len == 3:
                us_per_qn = int.from_bytes(payload, "big")
                events.append(StyleEvent(tick=abs_tick, event_type="meta_tempo", value=us_per_qn))
            elif meta_type == 0x54 and meta_len == 5:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="meta_smpte_offset", raw_data=payload)
                )
            elif meta_type == 0x58 and meta_len == 4:
                num, dd, cc, bb = struct.unpack(">BBBB", payload)
                denom = 1 << dd
                events.append(
                    StyleEvent(
                        tick=abs_tick,
                        event_type="meta_time_sig",
                        time_sig_num=num,
                        time_sig_denom=denom,
                        time_sig_cc=cc,
                        time_sig_bb=bb,
                    )
                )
            elif meta_type == 0x59 and meta_len == 2:
                sf, mi = struct.unpack(">bB", payload)
                events.append(
                    StyleEvent(
                        tick=abs_tick,
                        event_type="meta_key_sig",
                        key_sig_sf=sf,
                        key_sig_mi=1 if mi else 0,
                    )
                )
            else:
                events.append(
                    StyleEvent(
                        tick=abs_tick,
                        event_type="meta_unknown",
                        meta_type=meta_type,
                        raw_data=payload,
                    )
                )
            continue

        if status in (0xF0, 0xF7):
            sysex_len, pos = decode_vlq(track_data, pos)
            if pos + sysex_len > end:
                raise ValueError(f"Truncated SysEx event (need {sysex_len} bytes at {pos})")
            payload = track_data[pos : pos + sysex_len]
            pos += sysex_len
            full = (b"\xF0" + payload) if status == 0xF0 else payload
            events.append(StyleEvent(tick=abs_tick, event_type="sysex", sysex_data=full))
            continue

        msg_type = status & 0xF0
        channel = status & 0x0F

        if msg_type in (0xC0, 0xD0):
            if pos + 1 > end:
                raise ValueError(f"Truncated 1-byte channel message 0x{status:02X} at {pos}")
            d1 = track_data[pos]
            pos += 1
            if d1 > 127:
                raise ValueError(f"Invalid MIDI data byte 0x{d1:02X} (>127) at offset {pos - 1}")
            if msg_type == 0xC0:
                events.append(StyleEvent(tick=abs_tick, event_type="pc", channel=channel, value=d1))
            else:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="channel_pressure", channel=channel, value=d1)
                )
        elif msg_type in (0x80, 0x90, 0xA0, 0xB0, 0xE0):
            if pos + 2 > end:
                raise ValueError(f"Truncated 2-byte channel message 0x{status:02X} at {pos}")
            d1, d2 = track_data[pos], track_data[pos + 1]
            pos += 2
            if d1 > 127 or d2 > 127:
                raise ValueError(
                    f"Invalid MIDI data bytes (0x{d1:02X}, 0x{d2:02X}) (>127) at offset {pos - 2}"
                )
            if msg_type == 0x80:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="note_off", channel=channel, note=d1, velocity=d2)
                )
            elif msg_type == 0x90:
                events.append(
                    StyleEvent(tick=abs_tick, event_type="note_on", channel=channel, note=d1, velocity=d2)
                )
            elif msg_type == 0xA0:
                events.append(
                    StyleEvent(
                        tick=abs_tick, event_type="poly_aftertouch", channel=channel, note=d1, velocity=d2
                    )
                )
            elif msg_type == 0xB0:
                events.append(
                    StyleEvent(
                        tick=abs_tick, event_type="cc", channel=channel, controller=d1, value=d2
                    )
                )
            else:  # 0xE0 Pitch Bend (14-bit unsigned LSB-first)
                val14 = (d2 << 7) | d1
                events.append(
                    StyleEvent(tick=abs_tick, event_type="pitch_bend", channel=channel, value=val14)
                )
        else:
            raise ValueError(f"Unsupported MIDI status byte 0x{status:02X} at offset {pos - 1}")

    if eot_tick == 0 and abs_tick > 0:
        eot_tick = abs_tick
    return events, eot_tick


# ---------------------------------------------------------------------------
# CASM / CSEG / Sdec / Ctb2 / Ctab / Cntt encoding & decoding
# ---------------------------------------------------------------------------


def _encode_ct_common(rule: CASMRule) -> bytes:
    """Encode the 20-byte common prefix shared by ``Ctb2`` and ``Ctab``."""
    name_bytes = rule.name.encode("ascii", errors="replace")[:8].ljust(8, b" ")
    note_mask = rule.note_play_mask & 0x0FFF
    chord_mask = rule.chord_play_mask & 0x0FFFFFFFFF
    chord_bytes = chord_mask.to_bytes(5, "big")
    return (
        struct.pack(">B", rule.source_channel & 0x0F)
        + name_bytes
        + struct.pack(">BBH", rule.dest_channel & 0x0F, 1 if rule.editable else 0, note_mask)
        + chord_bytes
        + struct.pack(">BB", rule.source_chord_key & 0x0F, rule.source_chord_type)
    )


def _decode_ct_common(data: bytes) -> dict:
    if len(data) < 20:
        raise ValueError(f"CASM common header too short ({len(data)} < 20 bytes)")
    source_ch = data[0]
    name = data[1:9].decode("ascii", errors="replace").rstrip("\x00 ")
    dest_ch = data[9]
    editable = bool(data[10])
    note_play = struct.unpack(">H", data[11:13])[0] & 0x0FFF
    chord_play = int.from_bytes(data[13:18], "big") & 0x0FFFFFFFFF
    source_chord_key = data[18]
    source_chord_type = data[19]
    return {
        "source_channel": source_ch,
        "name": name,
        "dest_channel": dest_ch,
        "editable": editable,
        "note_play_mask": note_play,
        "chord_play_mask": chord_play,
        "source_chord_key": source_chord_key,
        "source_chord_type": source_chord_type,
    }


def _encode_ctb2_zone(zone: Ctb2Zone) -> bytes:
    ntr_byte = _NTR_TO_BYTE[zone.ntr]
    if zone.ntr == "guitar":
        rule_byte = _GTR_NTT_TO_BYTE[zone.ntt_rule]
    else:
        rule_byte = _STD_NTT_TO_BYTE[zone.ntt_rule]
    ntt_byte = ((1 if zone.ntt_bass else 0) << 7) | (rule_byte & 0x7F)
    retr_byte = _RETRIGGER_TO_BYTE[zone.retrigger_rule]
    return struct.pack(
        ">BBBBBB",
        ntr_byte,
        ntt_byte,
        zone.high_key,
        zone.note_low_limit,
        zone.note_high_limit,
        retr_byte,
    )


def _decode_ctb2_zone(data: bytes) -> Ctb2Zone:
    ntr_byte, ntt_byte, high_key, low_lim, high_lim, retr_byte = struct.unpack(">BBBBBB", data)
    ntr = _BYTE_TO_NTR.get(ntr_byte)
    if ntr is None:
        raise ValueError(f"Unknown Ctb2 NTR byte: {ntr_byte}")
    bass = bool(ntt_byte & 0x80)
    rule_code = ntt_byte & 0x7F
    if ntr == "guitar":
        ntt_rule = _BYTE_TO_GTR_NTT.get(rule_code)
        if ntt_rule is None:
            raise ValueError(f"Unknown Ctb2 guitar NTT rule byte: {rule_code}")
    else:
        ntt_rule = _BYTE_TO_STD_NTT.get(rule_code)
        if ntt_rule is None:
            raise ValueError(f"Unknown Ctb2 standard NTT rule byte: {rule_code}")
    retrigger = _BYTE_TO_RETRIGGER.get(retr_byte)
    if retrigger is None:
        raise ValueError(f"Unknown Ctb2 retrigger rule byte: {retr_byte}")
    return Ctb2Zone(
        ntr=ntr,  # type: ignore[arg-type]
        ntt_bass=bass,
        ntt_rule=ntt_rule,
        high_key=high_key,
        note_low_limit=low_lim,
        note_high_limit=high_lim,
        retrigger_rule=retrigger,  # type: ignore[arg-type]
    )


def _encode_ctb2(rule: CASMRule) -> bytes:
    payload = (
        _encode_ct_common(rule)
        + struct.pack(">BB", rule.lowest_note_of_middle, rule.highest_note_of_middle)
        + _encode_ctb2_zone(rule.low)
        + _encode_ctb2_zone(rule.middle)
        + _encode_ctb2_zone(rule.high)
        + rule.trailing_bytes
    )
    return b"Ctb2" + struct.pack(">I", len(payload)) + payload


def _decode_ctb2(payload: bytes) -> CASMRule:
    if len(payload) != 47:
        raise ValueError(f"Expected 47-byte Ctb2 payload, got {len(payload)}")
    common = _decode_ct_common(payload[:20])
    lowest_mid, highest_mid = struct.unpack(">BB", payload[20:22])
    low_zone = _decode_ctb2_zone(payload[22:28])
    mid_zone = _decode_ctb2_zone(payload[28:34])
    high_zone = _decode_ctb2_zone(payload[34:40])
    trailing = payload[40:47]
    return CASMRule(
        rule_type="Ctb2",
        **common,
        lowest_note_of_middle=lowest_mid,
        highest_note_of_middle=highest_mid,
        low=low_zone,
        middle=mid_zone,
        high=high_zone,
        trailing_bytes=trailing,
    )


def _encode_ctab(rule: CASMRule) -> bytes:
    ntr_byte = _NTR_TO_BYTE.get(rule.middle.ntr, 0)
    if ntr_byte > 1:
        ntr_byte = 0
    ctab_ntt_name = rule.ctab_ntt or (
        rule.middle.ntt_rule if rule.middle.ntt_rule in _CTAB_NTT_TO_BYTE else "melody"
    )
    ntt_byte = _CTAB_NTT_TO_BYTE[ctab_ntt_name]
    retr_byte = _RETRIGGER_TO_BYTE[rule.middle.retrigger_rule]
    payload = _encode_ct_common(rule) + struct.pack(
        ">BBBBBBB",
        ntr_byte,
        ntt_byte,
        rule.middle.high_key,
        rule.middle.note_low_limit,
        rule.middle.note_high_limit,
        retr_byte,
        rule.special_features_type,
    )
    if rule.special_features_type == 1:
        spec = rule.special_features_data.ljust(4, b"\x00")[:4]
        payload += spec
    elif rule.special_features_data:
        payload += rule.special_features_data
    return b"Ctab" + struct.pack(">I", len(payload)) + payload


def _decode_ctab(payload: bytes) -> CASMRule:
    if len(payload) < 27:
        raise ValueError(f"Expected >= 27-byte Ctab payload, got {len(payload)}")
    common = _decode_ct_common(payload[:20])
    ntr_byte, ntt_byte, high_key, low_lim, high_lim, retr_byte, spec_type = struct.unpack(
        ">BBBBBBB", payload[20:27]
    )
    ntr = _BYTE_TO_NTR.get(ntr_byte, "root-trans")
    if ntr == "guitar":
        ntr = "root-trans"
    ctab_ntt = _BYTE_TO_CTAB_NTT.get(ntt_byte)
    if ctab_ntt is None:
        raise ValueError(f"Unknown legacy Ctab NTT byte: {ntt_byte}")
    # Map legacy Ctab "bass" NTT to Ctb2Zone representation for uniform consumers.
    if ctab_ntt == "bass":
        zone_ntt_bass = True
        zone_ntt_rule = "melody"
    else:
        zone_ntt_bass = False
        zone_ntt_rule = ctab_ntt
    retrigger = _BYTE_TO_RETRIGGER.get(retr_byte)
    if retrigger is None:
        raise ValueError(f"Unknown Ctab retrigger rule byte: {retr_byte}")
    spec_data = payload[27:]
    zone = Ctb2Zone(
        ntr=ntr,  # type: ignore[arg-type]
        ntt_bass=zone_ntt_bass,
        ntt_rule=zone_ntt_rule,
        high_key=high_key,
        note_low_limit=low_lim,
        note_high_limit=high_lim,
        retrigger_rule=retrigger,  # type: ignore[arg-type]
    )
    return CASMRule(
        rule_type="Ctab",
        **common,
        lowest_note_of_middle=0,
        highest_note_of_middle=127,
        low=zone.model_copy(),
        middle=zone.model_copy(),
        high=zone.model_copy(),
        trailing_bytes=b"\x00" * 7,
        ctab_ntt=ctab_ntt,  # type: ignore[arg-type]
        special_features_type=spec_type,
        special_features_data=spec_data,
    )


def _encode_cntt(cntt: CnttOverride) -> bytes:
    ntt_byte = ((1 if cntt.ntt_bass else 0) << 7) | (_STD_NTT_TO_BYTE[cntt.ntt_rule] & 0x7F)
    return b"Cntt" + struct.pack(">IBB", 2, cntt.source_channel & 0x0F, ntt_byte)


def _decode_cntt(payload: bytes) -> CnttOverride:
    if len(payload) != 2:
        raise ValueError(f"Expected 2-byte Cntt payload, got {len(payload)}")
    source_ch, ntt_byte = struct.unpack(">BB", payload)
    bass = bool(ntt_byte & 0x80)
    rule_code = ntt_byte & 0x7F
    ntt_rule = _BYTE_TO_STD_NTT.get(rule_code)
    if ntt_rule is None:
        raise ValueError(f"Unknown Cntt NTT rule byte: {rule_code}")
    return CnttOverride(source_channel=source_ch, ntt_bass=bass, ntt_rule=ntt_rule)  # type: ignore[arg-type]


def _encode_casm(segments: list[CASMSegment]) -> bytes:
    casm_body = bytearray()
    for seg in segments:
        cseg_body = bytearray()
        sdec_bytes = ",".join(seg.sections).encode("utf-8")
        cseg_body.extend(b"Sdec" + struct.pack(">I", len(sdec_bytes)) + sdec_bytes)
        for rule in seg.rules:
            if rule.rule_type == "Ctab":
                cseg_body.extend(_encode_ctab(rule))
            else:
                cseg_body.extend(_encode_ctb2(rule))
        for cntt in seg.cntt_overrides:
            cseg_body.extend(_encode_cntt(cntt))
        casm_body.extend(b"CSEG" + struct.pack(">I", len(cseg_body)) + bytes(cseg_body))
    return b"CASM" + struct.pack(">I", len(casm_body)) + bytes(casm_body)


def _decode_casm(payload: bytes) -> list[CASMSegment]:
    segments: list[CASMSegment] = []
    pos = 0
    end = len(payload)
    while pos < end:
        if pos + 8 > end:
            raise ValueError(f"Truncated CASM subchunk header at offset {pos}")
        tag = payload[pos : pos + 4]
        length = struct.unpack(">I", payload[pos + 4 : pos + 8])[0]
        pos += 8
        if pos + length > end:
            raise ValueError(f"Truncated {tag!r} block inside CASM")
        if tag != b"CSEG":
            pos += length
            continue
        cseg_data = payload[pos : pos + length]
        pos += length

        sections: list[str] = []
        rules: list[CASMRule] = []
        cntts: list[CnttOverride] = []
        cpos = 0
        cend = len(cseg_data)
        while cpos < cend:
            if cpos + 8 > cend:
                raise ValueError(f"Truncated CSEG subchunk header at offset {cpos}")
            stag = cseg_data[cpos : cpos + 4]
            slen = struct.unpack(">I", cseg_data[cpos + 4 : cpos + 8])[0]
            cpos += 8
            if cpos + slen > cend:
                raise ValueError(f"Truncated {stag!r} payload inside CSEG")
            spayload = cseg_data[cpos : cpos + slen]
            cpos += slen

            if stag == b"Sdec":
                text = spayload.decode("utf-8")
                sections.extend(part.strip() for part in text.split(",") if part.strip())
            elif stag == b"Ctb2":
                rules.append(_decode_ctb2(spayload))
            elif stag == b"Ctab":
                rules.append(_decode_ctab(spayload))
            elif stag == b"Cntt":
                cntts.append(_decode_cntt(spayload))

        if sections:
            segments.append(CASMSegment(sections=sections, rules=rules, cntt_overrides=cntts))
    return segments


# ---------------------------------------------------------------------------
# OTSc encoding & decoding
# ---------------------------------------------------------------------------


def _encode_otsc(presets: list[OTSPreset]) -> bytes:
    otsc_body = bytearray()
    ordered = sorted(presets, key=lambda p: p.index)
    for preset in ordered:
        events: list[tuple[int, bytes]] = []
        for sx in preset.sysex_events:
            events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="sysex", sysex_data=sx))))
        for part in preset.parts:
            ch = part.channel
            setup_evs = [
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=0, value=part.msb),
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=32, value=part.lsb),
                StyleEvent(tick=0, event_type="pc", channel=ch, value=part.pc_midi),
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=7, value=part.volume),
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=10, value=part.pan),
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=11, value=part.expression),
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=91, value=part.reverb),
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=93, value=part.chorus),
                StyleEvent(tick=0, event_type="cc", channel=ch, controller=94, value=part.variation),
            ]
            for ev in setup_evs:
                events.append((ev.tick, encode_midi_event(ev)))
            for ev in part.extra_events:
                events.append((ev.tick, encode_midi_event(ev)))
        events.sort(key=lambda item: item[0])
        eot_tick = max((t for t, _ in events), default=0)
        otsc_body.extend(_encode_mtrk(events, eot_tick))
    return b"OTSc" + struct.pack(">I", len(otsc_body)) + bytes(otsc_body)


def _decode_otsc(payload: bytes) -> list[OTSPreset]:
    presets: list[OTSPreset] = []
    pos = 0
    end = len(payload)
    idx = 1
    while pos < end:
        if pos + 8 > end:
            raise ValueError(f"Truncated OTSc MTrk header at offset {pos}")
        tag = payload[pos : pos + 4]
        length = struct.unpack(">I", payload[pos + 4 : pos + 8])[0]
        pos += 8
        if pos + length > end:
            raise ValueError(f"Truncated OTSc MTrk payload at offset {pos}")
        if tag != b"MTrk":
            pos += length
            continue
        track_data = payload[pos : pos + length]
        pos += length

        events, _ = decode_mtrk_events(track_data)
        sysex_list: list[bytes] = []
        parts_by_ch: dict[int, OTSPart] = {}
        for ev in events:
            if ev.event_type == "sysex" and ev.sysex_data is not None:
                sysex_list.append(ev.sysex_data)
            elif ev.channel is not None and ev.event_type in ("cc", "pc"):
                if ev.channel not in parts_by_ch:
                    part_idx = len(parts_by_ch)
                    pname: OTSPartName = (
                        _OTS_PART_NAMES[part_idx] if part_idx < len(_OTS_PART_NAMES) else "left"
                    )
                    parts_by_ch[ev.channel] = OTSPart(part_name=pname, channel=ev.channel)
                part = parts_by_ch[ev.channel]
                if ev.event_type == "pc" and ev.value is not None:
                    part.pc_midi = ev.value
                elif ev.event_type == "cc" and ev.controller in _SETUP_CC_ATTRS and ev.value is not None:
                    setattr(part, _SETUP_CC_ATTRS[ev.controller], ev.value)
                else:
                    part.extra_events.append(ev)
            elif ev.channel is not None:
                if ev.channel not in parts_by_ch:
                    part_idx = len(parts_by_ch)
                    pname = _OTS_PART_NAMES[part_idx] if part_idx < len(_OTS_PART_NAMES) else "left"
                    parts_by_ch[ev.channel] = OTSPart(part_name=pname, channel=ev.channel)
                parts_by_ch[ev.channel].extra_events.append(ev)

        ordered_parts = [parts_by_ch[ch] for ch in sorted(parts_by_ch)]
        if not ordered_parts:
            ordered_parts = [
                OTSPart(part_name=_OTS_PART_NAMES[p], channel=p) for p in range(4)
            ]
        # Re-assign canonical part names cleanly for standard 4-channel tracks.
        for i, part in enumerate(ordered_parts[:4]):
            if part.channel == i:
                part.part_name = _OTS_PART_NAMES[i]
        if idx <= 4:
            presets.append(OTSPreset(index=idx, parts=ordered_parts[:4], sysex_events=sysex_list))
        idx += 1
    return presets


# ---------------------------------------------------------------------------
# FNRc / FNRP (MDB Metadata) encoding & decoding
# ---------------------------------------------------------------------------


def _encode_pascal_str(tag: bytes, text: str) -> bytes:
    raw = text.encode("utf-8")
    return tag + struct.pack(">I", len(raw)) + raw


def _decode_pascal_str(data: bytes, offset: int, expected_tag: bytes) -> tuple[str, int]:
    if offset + 8 > len(data):
        raise ValueError(f"Truncated {expected_tag!r} field in FNRP at offset {offset}")
    tag = data[offset : offset + 4]
    if tag != expected_tag:
        raise ValueError(f"Expected {expected_tag!r} inside FNRP, got {tag!r}")
    slen = struct.unpack(">I", data[offset + 4 : offset + 8])[0]
    start = offset + 8
    end = start + slen
    if end > len(data):
        raise ValueError(f"Truncated {expected_tag!r} string value in FNRP")
    return _decode_text_safe(data[start:end]), end


def _encode_fnrc(records: list[MDBRecord]) -> bytes:
    fnrc_body = bytearray()
    for rec in records:
        tempo_bytes = max(1, min(0xFFFFFF, rec.tempo_us_per_qn)).to_bytes(3, "big")
        payload = (
            tempo_bytes
            + struct.pack(">BB", rec.time_num, rec.time_denom)
            + _encode_pascal_str(b"Mnam", rec.song)
            + _encode_pascal_str(b"Gnam", rec.genre)
            + _encode_pascal_str(b"Kwd1", rec.keyword1)
            + _encode_pascal_str(b"Kwd2", rec.keyword2)
        )
        fnrc_body.extend(b"FNRP" + struct.pack(">I", len(payload)) + payload)
    return b"FNRc" + struct.pack(">I", len(fnrc_body)) + bytes(fnrc_body)


def _decode_fnrc(payload: bytes) -> list[MDBRecord]:
    records: list[MDBRecord] = []
    pos = 0
    end = len(payload)
    while pos < end:
        if pos + 8 > end:
            raise ValueError(f"Truncated FNRP header in FNRc at offset {pos}")
        tag = payload[pos : pos + 4]
        length = struct.unpack(">I", payload[pos + 4 : pos + 8])[0]
        pos += 8
        if pos + length > end:
            raise ValueError(f"Truncated FNRP payload in FNRc at offset {pos}")
        rec_data = payload[pos : pos + length]
        pos += length
        if tag != b"FNRP":
            continue
        if len(rec_data) < 5:
            raise ValueError(f"FNRP payload too short ({len(rec_data)} bytes)")
        us_per_qn = int.from_bytes(rec_data[0:3], "big")
        tempo_bpm = (60_000_000 / us_per_qn) if us_per_qn > 0 else 120.0
        time_num, time_denom = struct.unpack(">BB", rec_data[3:5])
        cursor = 5
        song, cursor = _decode_pascal_str(rec_data, cursor, b"Mnam")
        genre, cursor = _decode_pascal_str(rec_data, cursor, b"Gnam")
        keyword1, cursor = _decode_pascal_str(rec_data, cursor, b"Kwd1")
        keyword2, cursor = _decode_pascal_str(rec_data, cursor, b"Kwd2")
        records.append(
            MDBRecord(
                tempo_bpm=round(tempo_bpm, 4),
                time_num=time_num,
                time_denom=time_denom,
                song=song,
                genre=genre,
                keyword1=keyword1,
                keyword2=keyword2,
            )
        )
    return records


# ---------------------------------------------------------------------------
# Public API: write_sff2 / read_sff2
# ---------------------------------------------------------------------------


def _event_sort_key(ev: StyleEvent) -> tuple[int, int, int]:
    """Deterministic ordering for simultaneous events inside a section."""
    order = {
        "meta_marker": 0,
        "meta_track_name": 1,
        "sysex": 2,
        "meta_tempo": 3,
        "meta_time_sig": 4,
        "meta_key_sig": 5,
        "cc": 6,
        "pc": 7,
        "pitch_bend": 8,
        "channel_pressure": 9,
        "poly_aftertouch": 10,
        "note_off": 11,  # Release overlapping pitches before re-triggering at the same tick
        "note_on": 12,
    }.get(ev.event_type, 13)
    return (ev.tick, order, ev.channel or 0)


def write_sff2(style: StyleDocument) -> bytes:
    """Serialize a ``StyleDocument`` into a binary Yamaha SFF2 (or SFF1) `.sty` file."""
    tpb = ticks_per_bar(style.time_sig_num, style.time_sig_denom, style.ppq)
    mthd = b"MThd" + struct.pack(">IHHH", 6, 0, 1, style.ppq)

    track_events: list[tuple[int, bytes]] = []

    # 1. Prologue at tick 0
    us_per_qn = int(round(60_000_000 / style.tempo_bpm))
    track_events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="meta_track_name", text=style.name))))

    prologue_sysex = list(style.prologue_sysex)
    has_xg_on = any(_normalize_sysex_payload(sx) == _normalize_sysex_payload(XG_SYSTEM_ON_SYSEX) for sx in prologue_sysex)
    if not has_xg_on:
        track_events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="sysex", sysex_data=XG_SYSTEM_ON_SYSEX))))
    for sx in prologue_sysex:
        track_events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="sysex", sysex_data=sx))))

    track_events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="meta_marker", text=style.format_version))))
    track_events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="meta_tempo", value=us_per_qn))))
    track_events.append(
        (
            0,
            encode_midi_event(
                StyleEvent(
                    tick=0,
                    event_type="meta_time_sig",
                    time_sig_num=style.time_sig_num,
                    time_sig_denom=style.time_sig_denom,
                    time_sig_cc=24,
                    time_sig_bb=8,
                )
            ),
        )
    )
    track_events.append(
        (
            0,
            encode_midi_event(
                StyleEvent(
                    tick=0,
                    event_type="meta_key_sig",
                    key_sig_sf=style.key_sig_sf,
                    key_sig_mi=style.key_sig_mi,
                )
            ),
        )
    )
    for ev in sorted(style.extra_prologue_events, key=_event_sort_key):
        track_events.append((ev.tick, encode_midi_event(ev)))

    # 2. SInt setup marker at tick 0
    track_events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="meta_marker", text="SInt"))))
    for ch_setup in sorted(style.channels, key=lambda c: c.channel):
        ch = ch_setup.channel
        setup_evs = [
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=0, value=ch_setup.msb),
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=32, value=ch_setup.lsb),
            StyleEvent(tick=0, event_type="pc", channel=ch, value=ch_setup.pc_midi),
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=7, value=ch_setup.volume),
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=10, value=ch_setup.pan),
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=11, value=ch_setup.expression),
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=91, value=ch_setup.reverb),
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=93, value=ch_setup.chorus),
            StyleEvent(tick=0, event_type="cc", channel=ch, controller=94, value=ch_setup.variation),
        ]
        for ev in setup_evs:
            track_events.append((0, encode_midi_event(ev)))
        for ev in ch_setup.extra_events:
            track_events.append((0, encode_midi_event(ev)))

    for sx in style.sint_sysex:
        track_events.append((0, encode_midi_event(StyleEvent(tick=0, event_type="sysex", sysex_data=sx))))

    # Merge any explicit SInt section extra events at tick 0.
    musical_sections: list[StyleSection] = []
    for sec in style.sections:
        if sec.name == "SInt":
            for ev in sec.events:
                if ev.event_type == "meta_marker" and ev.text == "SInt":
                    continue
                track_events.append((0, encode_midi_event(ev)))
        else:
            musical_sections.append(sec)

    # 3. Musical sections in canonical order at exact bar-aligned tick offsets.
    musical_sections.sort(key=lambda s: _MUSICAL_SECTION_ORDER.get(s.name, 999))
    section_start_tick = 0
    for sec in musical_sections:
        sec_len = sec.length_ticks if sec.length_ticks is not None else sec.bars * tpb
        track_events.append(
            (section_start_tick, encode_midi_event(StyleEvent(tick=0, event_type="meta_marker", text=sec.name)))
        )
        max_event_tick = max(0, sec_len - 1) if sec_len > 0 else 0
        for ev in sorted(sec.events, key=_event_sort_key):
            if ev.event_type == "meta_marker" and ev.text == sec.name:
                continue
            clamped_tick = ev.tick
            if ev.event_type in ("note_on", "note_off") and sec_len > 0:
                clamped_tick = min(max(0, ev.tick), max_event_tick)
            elif sec_len > 0:
                clamped_tick = min(max(0, ev.tick), sec_len)
            track_events.append((section_start_tick + clamped_tick, encode_midi_event(ev)))
        section_start_tick += sec_len

    mtrk = _encode_mtrk(track_events, section_start_tick)

    out = bytearray()
    out.extend(mthd)
    out.extend(mtrk)
    if style.casm_segments:
        out.extend(_encode_casm(style.casm_segments))
    if style.ots_presets:
        out.extend(_encode_otsc(style.ots_presets))
    if style.mdb_records:
        out.extend(_encode_fnrc(style.mdb_records))
    return bytes(out)


def read_sff2(data: bytes) -> StyleDocument:
    """Parse a binary Yamaha SFF2 / SFF GE (or legacy SFF1) `.sty` file into a ``StyleDocument``."""
    pos = 0
    end = len(data)
    if end < 14:
        raise ValueError(f"SFF2 file too short ({end} bytes)")

    ppq = 1920
    mtrk_payload: Optional[bytes] = None
    casm_segments: list[CASMSegment] = []
    ots_presets: list[OTSPreset] = []
    mdb_records: list[MDBRecord] = []

    while pos < end:
        if pos + 8 > end:
            raise ValueError(f"Truncated top-level chunk header at offset {pos}")
        chunk_id = data[pos : pos + 4]
        chunk_len = struct.unpack(">I", data[pos + 4 : pos + 8])[0]
        pos += 8
        if pos + chunk_len > end:
            raise ValueError(f"Truncated chunk {chunk_id!r} (need {chunk_len} bytes at offset {pos})")
        payload = data[pos : pos + chunk_len]
        pos += chunk_len

        if chunk_id == b"MThd":
            if chunk_len != 6:
                raise ValueError(f"Expected 6-byte MThd payload, got {chunk_len}")
            _fmt, _ntrks, ppq = struct.unpack(">HHH", payload)
        elif chunk_id == b"MTrk":
            if mtrk_payload is None:
                mtrk_payload = payload
        elif chunk_id == b"CASM":
            casm_segments = _decode_casm(payload)
        elif chunk_id == b"OTSc":
            ots_presets = _decode_otsc(payload)
        elif chunk_id == b"FNRc":
            mdb_records = _decode_fnrc(payload)
        # Other optional chunks (e.g. MH, copyright blobs) are skipped safely.

    if mtrk_payload is None:
        raise ValueError("Missing MTrk chunk in SFF2 file")

    events, eot_tick = decode_mtrk_events(mtrk_payload)

    # Split MTrk events into Prologue, SInt, and musical sections using markers.
    name = "Untitled Style"
    format_version = "SFF2"
    tempo_bpm = 120.0
    time_sig_num = 4
    time_sig_denom = 4
    key_sig_sf = 0
    key_sig_mi = 0
    prologue_sysex: list[bytes] = []
    sint_sysex: list[bytes] = []
    extra_prologue_events: list[StyleEvent] = []
    channels_map: dict[int, ChannelSetup] = {}

    current_mode = "prologue"  # "prologue" | "sint" | "section"
    current_sec_name = ""
    current_sec_start = 0
    current_sec_events: list[StyleEvent] = []
    raw_sections: list[tuple[str, int, int, list[StyleEvent]]] = []

    def _is_section_marker(marker_text: str) -> bool:
        return marker_text in _MUSICAL_SECTION_SET or marker_text == "Break"

    for ev in events:
        if ev.event_type == "meta_marker" and ev.text is not None:
            marker = ev.text
            if marker in ("SFF2", "SFF1") and current_mode == "prologue":
                format_version = marker
                continue
            if marker == "SInt":
                current_mode = "sint"
                continue
            if _is_section_marker(marker):
                if current_mode == "section":
                    raw_sections.append(
                        (current_sec_name, current_sec_start, ev.tick - current_sec_start, current_sec_events)
                    )
                current_mode = "section"
                current_sec_name = marker
                current_sec_start = ev.tick
                current_sec_events = []
                continue

        if current_mode == "prologue":
            if ev.event_type == "meta_track_name" and ev.text is not None:
                name = ev.text
            elif ev.event_type == "meta_tempo" and ev.value:
                tempo_bpm = round(60_000_000 / ev.value, 4)
            elif ev.event_type == "meta_time_sig" and ev.time_sig_num and ev.time_sig_denom:
                time_sig_num = ev.time_sig_num
                time_sig_denom = ev.time_sig_denom
            elif ev.event_type == "meta_key_sig":
                key_sig_sf = ev.key_sig_sf if ev.key_sig_sf is not None else 0
                key_sig_mi = ev.key_sig_mi if ev.key_sig_mi is not None else 0
            elif ev.event_type == "sysex" and ev.sysex_data is not None:
                prologue_sysex.append(ev.sysex_data)
            else:
                extra_prologue_events.append(ev)
        elif current_mode == "sint":
            if ev.event_type == "sysex" and ev.sysex_data is not None:
                sint_sysex.append(ev.sysex_data)
            elif ev.channel is not None and 8 <= ev.channel <= 15:
                ch = ev.channel
                if ch not in channels_map:
                    channels_map[ch] = ChannelSetup(channel=ch, role=CANONICAL_CHANNEL_NAMES[ch])
                setup = channels_map[ch]
                if ev.event_type == "pc" and ev.value is not None:
                    setup.pc_midi = ev.value
                elif ev.event_type == "cc" and ev.controller in _SETUP_CC_ATTRS and ev.value is not None:
                    setattr(setup, _SETUP_CC_ATTRS[ev.controller], ev.value)
                else:
                    setup.extra_events.append(ev.model_copy(update={"tick": 0}))
            else:
                extra_prologue_events.append(ev)
        else:  # current_mode == "section"
            rel_tick = max(0, ev.tick - current_sec_start)
            current_sec_events.append(ev.model_copy(update={"tick": rel_tick}))

    if current_mode == "section":
        raw_sections.append(
            (current_sec_name, current_sec_start, max(0, eot_tick - current_sec_start), current_sec_events)
        )

    tpb = ticks_per_bar(time_sig_num, time_sig_denom, ppq)
    sections: list[StyleSection] = []
    for sec_name, _start, sec_len, sec_evs in raw_sections:
        bars = sec_len // tpb if tpb > 0 else 0
        sections.append(
            StyleSection(name=sec_name, bars=bars, events=sec_evs, length_ticks=sec_len)
        )

    return StyleDocument(
        name=name,
        tempo_bpm=tempo_bpm,
        time_sig_num=time_sig_num,
        time_sig_denom=time_sig_denom,
        key_sig_sf=key_sig_sf,
        key_sig_mi=key_sig_mi,
        ppq=ppq,
        format_version=format_version,  # type: ignore[arg-type]
        channels=[channels_map[ch] for ch in sorted(channels_map)],
        sections=sections,
        casm_segments=casm_segments,
        ots_presets=ots_presets,
        mdb_records=mdb_records,
        prologue_sysex=prologue_sysex,
        sint_sysex=sint_sysex,
        extra_prologue_events=extra_prologue_events,
    )
