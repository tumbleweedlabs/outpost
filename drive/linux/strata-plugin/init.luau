--!strict

-- Outpost Drive plugin for Strata (api_version = 3: annotations + sidebar).
-- - Directory annotations read the hidden read-only `.outpost-drive-status.json`
--   virtual file exposed inside each mounted folder via `strata.fs.read_text`.
-- - Sidebar ownership reads the daemon-published `sidebar_state.json` inside the
--   plugin directory (located via `sidebar_locator.luau`) and claims the local
--   FUSE mount out of Strata's built-in `DEVICES` section without subprocesses.

local M = {}

local STATUS_FILENAME = ".outpost-drive-status.json"
local MAX_STATUS_BYTES = 2 * 1024 * 1024
local STATUS_TTL_MS = 2000
local MAX_SIDEBAR_STATE_BYTES = 64 * 1024
local MAX_SIDEBAR_URI_BYTES = 1024
local MAX_SIDEBAR_SUBTITLE_BYTES = 128
local SIDEBAR_SECTION_ID = "outpost_drive"

type StateSpec = {
	tone: AnnotationTone,
	icon: string?,
	label_key: string,
	a11y_key: string,
	dimmed: boolean,
	muted_cell: boolean,
	show_badge: boolean,
	tint_name: boolean,
	sort_rank: number,
}

local STATE_SPECS: { [string]: StateSpec } = {
	conflict = {
		tone = "danger",
		icon = "strata-triangle-alert",
		label_key = "Sync conflict",
		a11y_key = "Outpost Drive: Sync conflict",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = true,
		sort_rank = 100,
	},
	error = {
		tone = "danger",
		icon = "strata-triangle-alert",
		label_key = "Sync error",
		a11y_key = "Outpost Drive: Sync error",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = true,
		sort_rank = 90,
	},
	pending = {
		tone = "info",
		icon = "strata-clock",
		label_key = "Pending sync",
		a11y_key = "Outpost Drive: Pending sync",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 70,
	},
	uploading = {
		tone = "accent",
		icon = "strata-arrow-up",
		label_key = "Uploading",
		a11y_key = "Outpost Drive: Uploading",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 60,
	},
	downloading = {
		tone = "info",
		icon = "strata-download",
		label_key = "Downloading",
		a11y_key = "Outpost Drive: Downloading",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 50,
	},
	available_offline = {
		tone = "success",
		icon = "strata-circle-check",
		label_key = "Available offline",
		a11y_key = "Outpost Drive: Available offline",
		dimmed = false,
		muted_cell = false,
		show_badge = true,
		tint_name = false,
		sort_rank = 30,
	},
	online_only = {
		tone = "info",
		icon = "strata-cloud",
		label_key = "Online only",
		a11y_key = "Outpost Drive: Online only",
		dimmed = true,
		muted_cell = true,
		show_badge = true,
		tint_name = false,
		sort_rank = 20,
	},
	cached = {
		tone = "muted",
		icon = nil,
		label_key = "Synced",
		a11y_key = "Outpost Drive: Synced",
		dimmed = false,
		muted_cell = true,
		show_badge = false,
		tint_name = false,
		sort_rank = 10,
	},
	ignored = {
		tone = "muted",
		icon = nil,
		label_key = "Not synced",
		a11y_key = "Outpost Drive: Not synced",
		dimmed = false,
		muted_cell = true,
		show_badge = false,
		tint_name = false,
		sort_rank = 0,
	},
}

local function cfg_bool(cfg: JsonObject?, key: string, default: boolean): boolean
	if type(cfg) ~= "table" then
		return default
	end
	local v = cfg[key]
	if type(v) == "boolean" then
		return v
	end
	return default
end

local function join_status_path(dir: string): string
	if string.sub(dir, -1) == "/" then
		return dir .. STATUS_FILENAME
	end
	return dir .. "/" .. STATUS_FILENAME
end

local function format_count(template: string, count: number): string
	return (string.gsub(template, "%%{count}", tostring(math.floor(count))))
end

local function non_neg_int(value: any): number
	if type(value) == "number" and value == value then
		return math.max(0, math.floor(value))
	end
	return 0
end

local function trim_ascii(value: string): string
	return (string.gsub(value, "^%s*(.-)%s*$", "%1"))
end

local function is_unreserved_uri_byte(b: number): boolean
	return (b >= 65 and b <= 90)
		or (b >= 97 and b <= 122)
		or (b >= 48 and b <= 57)
		or b == 45
		or b == 46
		or b == 95
		or b == 126
		or b == 47
end

local function path_to_file_uri(raw_path: string): string?
	if type(raw_path) ~= "string" or #raw_path < 2 or string.sub(raw_path, 1, 1) ~= "/" then
		return nil
	end

	local path = raw_path
	while #path > 1 and string.sub(path, -1) == "/" do
		path = string.sub(path, 1, #path - 1)
	end
	if #path < 2 then
		return nil
	end

	local parts: { string } = {}
	local seg_start = 2
	local len = #path
	for i = 1, len do
		local b = string.byte(path, i)
		if b == nil or b < 32 or b == 127 or b == 92 then
			return nil
		end
		if i >= 2 then
			if b == 47 then
				local seg = string.sub(path, seg_start, i - 1)
				if seg == ".." then
					return nil
				end
				seg_start = i + 1
			end
		end
		if is_unreserved_uri_byte(b) then
			table.insert(parts, string.char(b))
		else
			table.insert(parts, string.format("%%%02X", b))
		end
	end
	if string.sub(path, seg_start, len) == ".." then
		return nil
	end

	local uri = "file://" .. table.concat(parts)
	if #uri > MAX_SIDEBAR_URI_BYTES then
		return nil
	end
	return uri
end

local function read_daemon_sidebar_state(): { [string]: any }?
	local ok_loc, locator = pcall(require, "./sidebar_locator")
	if not ok_loc or type(locator) ~= "table" then
		return nil
	end
	local state_path = (locator :: any).state_path
	if type(state_path) ~= "string" or #state_path == 0 then
		return nil
	end
	local ok_read, raw = pcall(strata.fs.read_text, state_path, MAX_SIDEBAR_STATE_BYTES)
	if not ok_read or type(raw) ~= "string" or #raw == 0 then
		return nil
	end
	local ok_dec, payload = pcall(strata.json.decode, raw)
	if not ok_dec or type(payload) ~= "table" then
		return nil
	end
	if (payload :: any).version ~= 1 then
		return nil
	end
	return payload :: { [string]: any }
end

local function build_sidebar_status(
	state: { [string]: any }?
): (string, SidebarBadge?)
	if state == nil then
		return "drive", nil
	end

	local sync_state = if type(state.sync_state) == "string" then state.sync_state else "idle"
	local conflict_count = non_neg_int(state.conflict_count)
	local pending_count = non_neg_int(state.pending_count)
	local active_transfers = non_neg_int(state.active_transfers)
	local locked = state.locked == true or sync_state == "locked"

	local icon = "drive"
	if conflict_count > 0 or sync_state == "error" then
		icon = "warning"
	elseif locked then
		icon = "lock"
	end

	if conflict_count > 0 then
		local text: string
		if conflict_count == 1 then
			text = strata.i18n.tr("1 conflict")
		else
			text = format_count(strata.i18n.tr("%{count} conflicts"), conflict_count)
		end
		return icon, {
			tone = "danger",
			text = text,
			dot = true,
		}
	end

	if locked then
		return icon, {
			tone = "danger",
			text = strata.i18n.tr("Locked"),
			dot = true,
		}
	elseif sync_state == "error" then
		return icon, {
			tone = "danger",
			text = strata.i18n.tr("Error"),
			dot = true,
		}
	elseif sync_state == "paused" then
		return icon, {
			tone = "warning",
			text = strata.i18n.tr("Paused"),
			dot = true,
		}
	elseif sync_state == "offline" then
		return icon, {
			tone = "muted",
			text = strata.i18n.tr("Offline"),
			dot = true,
		}
	elseif sync_state == "syncing" or active_transfers > 0 then
		return icon, {
			tone = "accent",
			text = strata.i18n.tr("Syncing"),
			dot = true,
		}
	elseif pending_count > 0 then
		return icon, {
			tone = "info",
			text = strata.i18n.tr("Pending"),
			dot = true,
		}
	end

	return icon, nil
end

local function build_item_annotation(state_name: string, is_dir: boolean): ItemAnnotation?
	local spec = STATE_SPECS[state_name]
	if not spec then
		return nil
	end

	local label = strata.i18n.tr(spec.label_key)
	local cell: ColumnCell = {
		text = label,
		tone = spec.tone,
		muted = spec.muted_cell,
		sort_rank = spec.sort_rank,
	}

	local ann: ItemAnnotation = {
		dimmed = spec.dimmed and not is_dir,
		cells = {
			sync_status = cell,
		},
		a11y_label = strata.i18n.tr(spec.a11y_key),
	}

	if spec.show_badge then
		ann.badge = {
			tone = spec.tone,
			style = "icon",
			icon = spec.icon,
		}
	end

	if spec.tint_name then
		ann.name_tone = spec.tone
	end

	return ann
end

local function build_header_badges(
	mount_status: string,
	conflict_count: number,
	pending_count: number
): { HeaderBadge }
	local badges: { HeaderBadge } = {}

	if conflict_count > 0 then
		local text: string
		if conflict_count == 1 then
			text = strata.i18n.tr("1 Sync Conflict")
		else
			text = format_count(strata.i18n.tr("%{count} Sync Conflicts"), conflict_count)
		end
		table.insert(badges, {
			id = "conflicts",
			text = text,
			icon = "strata-triangle-alert",
			tone = "danger",
		})
	end

	if mount_status == "locked" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Drive locked"),
			icon = "strata-lock",
			tone = "danger",
		})
	elseif mount_status == "error" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Sync error"),
			icon = "strata-triangle-alert",
			tone = "danger",
		})
	elseif mount_status == "paused" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Sync paused"),
			icon = "strata-pause",
			tone = "warning",
		})
	elseif mount_status == "offline" then
		table.insert(badges, {
			id = "mount",
			text = strata.i18n.tr("Offline"),
			icon = "strata-unplug",
			tone = "muted",
		})
	elseif mount_status == "syncing" then
		local text: string
		if pending_count > 0 then
			text = format_count(strata.i18n.tr("Syncing (%{count} pending)"), pending_count)
		else
			text = strata.i18n.tr("Syncing")
		end
		table.insert(badges, {
			id = "mount",
			text = text,
			icon = "strata-refresh",
			tone = "accent",
		})
	end

	return badges
end

function M.annotate_directory(ctx: DirectoryAnnotateCtx): DirectoryAnnotation?
	if type(ctx) ~= "table" or type(ctx.dir) ~= "string" or #ctx.dir == 0 then
		return nil
	end

	local status_path = join_status_path(ctx.dir)
	local ok_read, raw = pcall(strata.fs.read_text, status_path, MAX_STATUS_BYTES)
	if not ok_read or type(raw) ~= "string" or #raw == 0 then
		return nil
	end

	local ok_decode, payload = pcall(strata.json.decode, raw)
	if not ok_decode or type(payload) ~= "table" then
		return nil
	end

	if payload.version ~= 1 then
		return nil
	end

	local mount_status = if type(payload.mount_status) == "string" then payload.mount_status else "idle"
	local conflict_count = if type(payload.conflict_count) == "number" and payload.conflict_count == payload.conflict_count
		then math.max(0, math.floor(payload.conflict_count))
		else 0
	local pending_count = if type(payload.pending_count) == "number" and payload.pending_count == payload.pending_count
		then math.max(0, math.floor(payload.pending_count))
		else 0

	local items: { [string]: ItemAnnotation } = {}
	local raw_items = payload.items
	if type(raw_items) == "table" then
		for name, entry in raw_items do
			if type(name) == "string" and type(entry) == "table" and type(entry.state) == "string" then
				local ann = build_item_annotation(entry.state, entry.is_dir == true)
				if ann then
					items[name] = ann
				end
			end
		end
	end

	local show_header_badge = cfg_bool(ctx.config, "show_header_badge", true)
	local header_badges: { HeaderBadge } = if show_header_badge
		then build_header_badges(mount_status, conflict_count, pending_count)
		else {}

	return {
		active = true,
		header_badges = header_badges,
		items = items,
		ttl_ms = STATUS_TTL_MS,
	}
end

function M.sidebar_items(_ctx: SidebarRefreshCtx): SidebarSnapshot?
	local override_path: string? = nil
	local ok_cfg, raw_override = pcall(strata.config.get, "mount_path")
	if ok_cfg and type(raw_override) == "string" then
		local trimmed = trim_ascii(raw_override)
		if #trimmed > 0 then
			override_path = trimmed
		end
	end

	local daemon_state = read_daemon_sidebar_state()
	local mountpoint: string? = nil
	local status_for_row: { [string]: any }? = nil

	if override_path ~= nil then
		mountpoint = override_path
		if daemon_state ~= nil and daemon_state.mountpoint == override_path then
			status_for_row = daemon_state
		end
	elseif daemon_state ~= nil and daemon_state.mounted == true then
		local mp = daemon_state.mountpoint
		if type(mp) == "string" and #mp > 0 then
			mountpoint = mp
			status_for_row = daemon_state
		end
	end

	if mountpoint == nil then
		return {
			sections = {
				{
					id = SIDEBAR_SECTION_ID,
					items = {},
				},
			},
		}
	end

	local mount_uri = path_to_file_uri(mountpoint)
	if mount_uri == nil then
		return {
			sections = {
				{
					id = SIDEBAR_SECTION_ID,
					items = {},
				},
			},
		}
	end

	local icon, badge = build_sidebar_status(status_for_row)
	local subtitle: string? = if #mountpoint <= MAX_SIDEBAR_SUBTITLE_BYTES then mountpoint else nil
	local actions: { SidebarItemAction } = {
		{
			id = "open",
			label = strata.i18n.tr("Open"),
			icon = "drive",
			kind = "open_uri",
			uri = mount_uri,
		},
		{
			id = "refresh",
			label = strata.i18n.tr("Refresh status"),
			icon = "refresh",
			kind = "refresh",
		},
	}

	local item: SidebarItem = {
		id = "mount",
		label = strata.i18n.tr("Outpost Drive"),
		subtitle = subtitle,
		icon = icon,
		uri = mount_uri,
		badge = badge,
		disabled = false,
		actions = actions,
	}

	return {
		sections = {
			{
				id = SIDEBAR_SECTION_ID,
				items = { item },
			},
		},
	}
end

return M
