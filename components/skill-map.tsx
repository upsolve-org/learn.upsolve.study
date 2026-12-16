interface Skill {
	label: string;
	level: number;
	focus: boolean;
	note: string;
}

export interface SkillMapData {
	topic: string;
	overall: number;
	skills: Skill[];
}

function clampNumber(value: number, min: number, max: number): number {
	if (Number.isNaN(value)) return min;
	const clamped = Math.min(max, Math.max(min, value));
	return clamped === 0 ? 0 : clamped;
}

export function parseSkillMap(language: string, source: string): SkillMapData | null {
	if (typeof language !== "string" || typeof source !== "string") return null;
	const lang = language.trim().toLowerCase();
	const legacy = lang !== "skill-map";
	if (legacy && (!["", "text", "plaintext", "txt", "ascii"].includes(lang) || !/^\s*Topic:/i.test(source))) return null;
	const trimmed = source.trim();
	if (!trimmed) return null;
	const [heading, ...rows] = trimmed.split(/\r?\n/);
	const headerMatch = /^Topic:\s*(.+?)\s+overall:\s*(.+)$/i.exec(heading?.trim() ?? "");
	if (!headerMatch) return null;
	const topic = headerMatch[1]!.trim();
	if (!topic) return null;
	// Strip optional leading visual bar ("[██  ]" or bare "██░░") without space-overlapping quantifiers.
	const overallRaw = headerMatch[2]!
		.replace(/^(?:\[[█▓▒░▏▎▍▌▋▊▉ ]+\]|[█▓▒░▏▎▍▌▋▊▉]+)\s*/, "")
		.trim();
	const pctMatch = /^(\d+(?:\.\d+)?)\s*%$/.exec(overallRaw);
	if (!pctMatch) return null;
	const overall = Number(pctMatch[1]);
	if (!Number.isFinite(overall) || overall < 0 || overall > 100) return null;
	const skills: Skill[] = [];
	const focusMarker = /(?:<-|←|\*)?\s*current focus\b/i;
	for (const line of rows) {
		const row = line.trim();
		if (!row || /^[-─━=]+$/.test(row)) continue;
		const match = legacy
			? /^(.+?)\s+\[[█▓▒░▏▎▍▌▋▊▉ #=.-]+\]\s*(-?\d+(?:\.\d+)?)\s*\/\s*5\b(.*)$/.exec(row)
			: /^(.+?)\s+(-?\d+(?:\.\d+)?)\s*\/\s*5\b(.*)$/.exec(row);
		if (!match) return null;
		const label = match[1]!.trim();
		if (!label) return null;
		const level = clampNumber(Number(match[2]), 0, 5);
		const tail = match[3]!;
		skills.push({
			label,
			level,
			focus: focusMarker.test(tail),
			note: tail.replace(focusMarker, "").trim().replace(/^\*\s*/, ""),
		});
	}
	return skills.length ? { topic, overall, skills } : null;
}

function Bar({ label, value, max, valueText }: { label: string; value: number; max: number; valueText?: string }) {
	const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
	const safeValue = clampNumber(value, 0, safeMax);
	const percent = Math.round(((100 * safeValue) / safeMax) * 100) / 100;
	return (
		<div
			role="progressbar"
			aria-label={label}
			aria-valuenow={safeValue}
			aria-valuemin={0}
			aria-valuemax={safeMax}
			aria-valuetext={valueText}
			className="h-1.5 overflow-hidden rounded-full bg-muted"
		>
			<div className="h-full rounded-full bg-(--lh-success)" style={{ width: `${percent}%` }} />
		</div>
	);
}

export function SkillMap({ map }: { map: SkillMapData }) {
	const topic = map.topic.trim() || "Skill map";
	const overall = clampNumber(map.overall, 0, 100);
	const skills = Array.isArray(map.skills) ? map.skills : [];
	return (
		<section aria-label={topic} className="my-4 w-full max-w-2xl min-w-0 space-y-4 border-y border-border py-4">
			<div className="min-w-0 space-y-2">
				<div className="flex items-baseline justify-between gap-3">
					<strong className="min-w-0 break-words [overflow-wrap:anywhere]">{topic}</strong>
					<span className="shrink-0 text-sm tabular-nums">{overall}% overall</span>
				</div>
				<Bar label={`${topic} overall`} value={overall} max={100} valueText={`${overall}%`} />
			</div>
			{skills.length > 0 && (
				<div className="grid gap-3">
					{skills.map((skill, i) => {
						const label = skill.label.trim() || `Skill ${i + 1}`;
						const level = clampNumber(skill.level, 0, 5);
						const note = skill.note?.trim() ?? "";
						return (
							<div key={i} className="min-w-0 space-y-1">
								<div className="flex items-baseline justify-between gap-3 text-sm">
									<span className="min-w-0 break-words [overflow-wrap:anywhere]">
										{label}
										{skill.focus && <span className="ml-2 font-medium text-(--lh-success)">Current focus</span>}
										{note && <span className="ml-2 text-muted-foreground">{note}</span>}
									</span>
									<span className="shrink-0 tabular-nums">{level}/5</span>
								</div>
								<Bar label={label} value={level} max={5} valueText={`${level} out of 5`} />
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}
