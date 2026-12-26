// Text machinery for Quarry: HTML extraction, tokenising, stopwords, stemming.
// Written for this project, with no parsing or NLP libraries.
//
// Scope, stated plainly: stemming and stopwords are English. Tokenising is
// not English-only: words in other scripts (Greek, Cyrillic, Arabic,
// Hebrew, Hindi, Chinese, Japanese, Korean and the rest) are kept as terms
// in their own script, folded for case and Latin accents, so a page and a
// query in the same script meet. There is no transliteration between
// scripts and no stemming outside English.

// Negation words are deliberately not stopwords: "not", "no" and "nor"
// carry meaning a search must not silently drop. The engine treats a
// standalone "not" as a negation operator; the words themselves are also
// indexed, so a page that says "not rejected" can be found as written.
const STOPWORDS = new Set(
  (
    "a an the and or but if then else when at by for with about into through " + "after over between out against during without before under around among " +
    "am is are was were be been being have has had having do does did doing " + "would should could ought i you he she it we they them his her its our " +
    "their this that these those as of to in on from so too very " + "can will just than one two all any how what which who whom why"
  ).split(" "),
);

// The full HTML named character reference table. A partial table
// leaves names such as &Omega; literal in the text, where they
// tokenize into spurious search terms.
const ENTITIES: Record<string, string> = {
  "AElig":"Æ", "AMP":"&", "Aacute":"Á", "Abreve":"Ă", "Acirc":"Â", "Acy":"А",
  "Afr":"𝔄", "Agrave":"À", "Alpha":"Α", "Amacr":"Ā", "And":"⩓", "Aogon":"Ą",
  "Aopf":"𝔸", "ApplyFunction":"⁡", "Aring":"Å", "Ascr":"𝒜", "Assign":"≔", "Atilde":"Ã",
  "Auml":"Ä", "Backslash":"∖", "Barv":"⫧", "Barwed":"⌆", "Bcy":"Б", "Because":"∵",
  "Bernoullis":"ℬ", "Beta":"Β", "Bfr":"𝔅", "Bopf":"𝔹", "Breve":"˘", "Bscr":"ℬ",
  "Bumpeq":"≎", "CHcy":"Ч", "COPY":"©", "Cacute":"Ć", "Cap":"⋒", "CapitalDifferentialD":"ⅅ",
  "Cayleys":"ℭ", "Ccaron":"Č", "Ccedil":"Ç", "Ccirc":"Ĉ", "Cconint":"∰", "Cdot":"Ċ",
  "Cedilla":"¸", "CenterDot":"·", "Cfr":"ℭ", "Chi":"Χ", "CircleDot":"⊙", "CircleMinus":"⊖",
  "CirclePlus":"⊕", "CircleTimes":"⊗", "ClockwiseContourIntegral":"∲", "CloseCurlyDoubleQuote":"”", "CloseCurlyQuote":"’", "Colon":"∷",
  "Colone":"⩴", "Congruent":"≡", "Conint":"∯", "ContourIntegral":"∮", "Copf":"ℂ", "Coproduct":"∐",
  "CounterClockwiseContourIntegral":"∳", "Cross":"⨯", "Cscr":"𝒞", "Cup":"⋓", "CupCap":"≍", "DD":"ⅅ",
  "DDotrahd":"⤑", "DJcy":"Ђ", "DScy":"Ѕ", "DZcy":"Џ", "Dagger":"‡", "Darr":"↡",
  "Dashv":"⫤", "Dcaron":"Ď", "Dcy":"Д", "Del":"∇", "Delta":"Δ", "Dfr":"𝔇",
  "DiacriticalAcute":"´", "DiacriticalDot":"˙", "DiacriticalDoubleAcute":"˝", "DiacriticalGrave":"`", "DiacriticalTilde":"˜", "Diamond":"⋄",
  "DifferentialD":"ⅆ", "Dopf":"𝔻", "Dot":"¨", "DotDot":"⃜", "DotEqual":"≐", "DoubleContourIntegral":"∯",
  "DoubleDot":"¨", "DoubleDownArrow":"⇓", "DoubleLeftArrow":"⇐", "DoubleLeftRightArrow":"⇔", "DoubleLeftTee":"⫤", "DoubleLongLeftArrow":"⟸",
  "DoubleLongLeftRightArrow":"⟺", "DoubleLongRightArrow":"⟹", "DoubleRightArrow":"⇒", "DoubleRightTee":"⊨", "DoubleUpArrow":"⇑", "DoubleUpDownArrow":"⇕",
  "DoubleVerticalBar":"∥", "DownArrow":"↓", "DownArrowBar":"⤓", "DownArrowUpArrow":"⇵", "DownBreve":"̑", "DownLeftRightVector":"⥐",
  "DownLeftTeeVector":"⥞", "DownLeftVector":"↽", "DownLeftVectorBar":"⥖", "DownRightTeeVector":"⥟", "DownRightVector":"⇁", "DownRightVectorBar":"⥗",
  "DownTee":"⊤", "DownTeeArrow":"↧", "Downarrow":"⇓", "Dscr":"𝒟", "Dstrok":"Đ", "ENG":"Ŋ",
  "ETH":"Ð", "Eacute":"É", "Ecaron":"Ě", "Ecirc":"Ê", "Ecy":"Э", "Edot":"Ė",
  "Efr":"𝔈", "Egrave":"È", "Element":"∈", "Emacr":"Ē", "EmptySmallSquare":"◻", "EmptyVerySmallSquare":"▫",
  "Eogon":"Ę", "Eopf":"𝔼", "Epsilon":"Ε", "Equal":"⩵", "EqualTilde":"≂", "Equilibrium":"⇌",
  "Escr":"ℰ", "Esim":"⩳", "Eta":"Η", "Euml":"Ë", "Exists":"∃", "ExponentialE":"ⅇ",
  "Fcy":"Ф", "Ffr":"𝔉", "FilledSmallSquare":"◼", "FilledVerySmallSquare":"▪", "Fopf":"𝔽", "ForAll":"∀",
  "Fouriertrf":"ℱ", "Fscr":"ℱ", "GJcy":"Ѓ", "GT":">", "Gamma":"Γ", "Gammad":"Ϝ",
  "Gbreve":"Ğ", "Gcedil":"Ģ", "Gcirc":"Ĝ", "Gcy":"Г", "Gdot":"Ġ", "Gfr":"𝔊",
  "Gg":"⋙", "Gopf":"𝔾", "GreaterEqual":"≥", "GreaterEqualLess":"⋛", "GreaterFullEqual":"≧", "GreaterGreater":"⪢",
  "GreaterLess":"≷", "GreaterSlantEqual":"⩾", "GreaterTilde":"≳", "Gscr":"𝒢", "Gt":"≫", "HARDcy":"Ъ",
  "Hacek":"ˇ", "Hat":"^", "Hcirc":"Ĥ", "Hfr":"ℌ", "HilbertSpace":"ℋ", "Hopf":"ℍ",
  "HorizontalLine":"─", "Hscr":"ℋ", "Hstrok":"Ħ", "HumpDownHump":"≎", "HumpEqual":"≏", "IEcy":"Е",
  "IJlig":"Ĳ", "IOcy":"Ё", "Iacute":"Í", "Icirc":"Î", "Icy":"И", "Idot":"İ",
  "Ifr":"ℑ", "Igrave":"Ì", "Im":"ℑ", "Imacr":"Ī", "ImaginaryI":"ⅈ", "Implies":"⇒",
  "Int":"∬", "Integral":"∫", "Intersection":"⋂", "InvisibleComma":"⁣", "InvisibleTimes":"⁢", "Iogon":"Į",
  "Iopf":"𝕀", "Iota":"Ι", "Iscr":"ℐ", "Itilde":"Ĩ", "Iukcy":"І", "Iuml":"Ï",
  "Jcirc":"Ĵ", "Jcy":"Й", "Jfr":"𝔍", "Jopf":"𝕁", "Jscr":"𝒥", "Jsercy":"Ј",
  "Jukcy":"Є", "KHcy":"Х", "KJcy":"Ќ", "Kappa":"Κ", "Kcedil":"Ķ", "Kcy":"К",
  "Kfr":"𝔎", "Kopf":"𝕂", "Kscr":"𝒦", "LJcy":"Љ", "LT":"<", "Lacute":"Ĺ",
  "Lambda":"Λ", "Lang":"⟪", "Laplacetrf":"ℒ", "Larr":"↞", "Lcaron":"Ľ", "Lcedil":"Ļ",
  "Lcy":"Л", "LeftAngleBracket":"⟨", "LeftArrow":"←", "LeftArrowBar":"⇤", "LeftArrowRightArrow":"⇆", "LeftCeiling":"⌈",
  "LeftDoubleBracket":"⟦", "LeftDownTeeVector":"⥡", "LeftDownVector":"⇃", "LeftDownVectorBar":"⥙", "LeftFloor":"⌊", "LeftRightArrow":"↔",
  "LeftRightVector":"⥎", "LeftTee":"⊣", "LeftTeeArrow":"↤", "LeftTeeVector":"⥚", "LeftTriangle":"⊲", "LeftTriangleBar":"⧏",
  "LeftTriangleEqual":"⊴", "LeftUpDownVector":"⥑", "LeftUpTeeVector":"⥠", "LeftUpVector":"↿", "LeftUpVectorBar":"⥘", "LeftVector":"↼",
  "LeftVectorBar":"⥒", "Leftarrow":"⇐", "Leftrightarrow":"⇔", "LessEqualGreater":"⋚", "LessFullEqual":"≦", "LessGreater":"≶",
  "LessLess":"⪡", "LessSlantEqual":"⩽", "LessTilde":"≲", "Lfr":"𝔏", "Ll":"⋘", "Lleftarrow":"⇚",
  "Lmidot":"Ŀ", "LongLeftArrow":"⟵", "LongLeftRightArrow":"⟷", "LongRightArrow":"⟶", "Longleftarrow":"⟸", "Longleftrightarrow":"⟺",
  "Longrightarrow":"⟹", "Lopf":"𝕃", "LowerLeftArrow":"↙", "LowerRightArrow":"↘", "Lscr":"ℒ", "Lsh":"↰",
  "Lstrok":"Ł", "Lt":"≪", "Map":"⤅", "Mcy":"М", "MediumSpace":" ", "Mellintrf":"ℳ",
  "Mfr":"𝔐", "MinusPlus":"∓", "Mopf":"𝕄", "Mscr":"ℳ", "Mu":"Μ", "NJcy":"Њ",
  "Nacute":"Ń", "Ncaron":"Ň", "Ncedil":"Ņ", "Ncy":"Н", "NegativeMediumSpace":"​", "NegativeThickSpace":"​",
  "NegativeThinSpace":"​", "NegativeVeryThinSpace":"​", "NestedGreaterGreater":"≫", "NestedLessLess":"≪", "NewLine":"\n", "Nfr":"𝔑",
  "NoBreak":"⁠", "NonBreakingSpace":" ", "Nopf":"ℕ", "Not":"⫬", "NotCongruent":"≢", "NotCupCap":"≭",
  "NotDoubleVerticalBar":"∦", "NotElement":"∉", "NotEqual":"≠", "NotEqualTilde":"≂̸", "NotExists":"∄", "NotGreater":"≯",
  "NotGreaterEqual":"≱", "NotGreaterFullEqual":"≧̸", "NotGreaterGreater":"≫̸", "NotGreaterLess":"≹", "NotGreaterSlantEqual":"⩾̸", "NotGreaterTilde":"≵",
  "NotHumpDownHump":"≎̸", "NotHumpEqual":"≏̸", "NotLeftTriangle":"⋪", "NotLeftTriangleBar":"⧏̸", "NotLeftTriangleEqual":"⋬", "NotLess":"≮",
  "NotLessEqual":"≰", "NotLessGreater":"≸", "NotLessLess":"≪̸", "NotLessSlantEqual":"⩽̸", "NotLessTilde":"≴", "NotNestedGreaterGreater":"⪢̸",
  "NotNestedLessLess":"⪡̸", "NotPrecedes":"⊀", "NotPrecedesEqual":"⪯̸", "NotPrecedesSlantEqual":"⋠", "NotReverseElement":"∌", "NotRightTriangle":"⋫",
  "NotRightTriangleBar":"⧐̸", "NotRightTriangleEqual":"⋭", "NotSquareSubset":"⊏̸", "NotSquareSubsetEqual":"⋢", "NotSquareSuperset":"⊐̸", "NotSquareSupersetEqual":"⋣",
  "NotSubset":"⊂⃒", "NotSubsetEqual":"⊈", "NotSucceeds":"⊁", "NotSucceedsEqual":"⪰̸", "NotSucceedsSlantEqual":"⋡", "NotSucceedsTilde":"≿̸",
  "NotSuperset":"⊃⃒", "NotSupersetEqual":"⊉", "NotTilde":"≁", "NotTildeEqual":"≄", "NotTildeFullEqual":"≇", "NotTildeTilde":"≉",
  "NotVerticalBar":"∤", "Nscr":"𝒩", "Ntilde":"Ñ", "Nu":"Ν", "OElig":"Œ", "Oacute":"Ó",
  "Ocirc":"Ô", "Ocy":"О", "Odblac":"Ő", "Ofr":"𝔒", "Ograve":"Ò", "Omacr":"Ō",
  "Omega":"Ω", "Omicron":"Ο", "Oopf":"𝕆", "OpenCurlyDoubleQuote":"“", "OpenCurlyQuote":"‘", "Or":"⩔",
  "Oscr":"𝒪", "Oslash":"Ø", "Otilde":"Õ", "Otimes":"⨷", "Ouml":"Ö", "OverBar":"‾",
  "OverBrace":"⏞", "OverBracket":"⎴", "OverParenthesis":"⏜", "PartialD":"∂", "Pcy":"П", "Pfr":"𝔓",
  "Phi":"Φ", "Pi":"Π", "PlusMinus":"±", "Poincareplane":"ℌ", "Popf":"ℙ", "Pr":"⪻",
  "Precedes":"≺", "PrecedesEqual":"⪯", "PrecedesSlantEqual":"≼", "PrecedesTilde":"≾", "Prime":"″", "Product":"∏",
  "Proportion":"∷", "Proportional":"∝", "Pscr":"𝒫", "Psi":"Ψ", "QUOT":"\"", "Qfr":"𝔔",
  "Qopf":"ℚ", "Qscr":"𝒬", "RBarr":"⤐", "REG":"®", "Racute":"Ŕ", "Rang":"⟫",
  "Rarr":"↠", "Rarrtl":"⤖", "Rcaron":"Ř", "Rcedil":"Ŗ", "Rcy":"Р", "Re":"ℜ",
  "ReverseElement":"∋", "ReverseEquilibrium":"⇋", "ReverseUpEquilibrium":"⥯", "Rfr":"ℜ", "Rho":"Ρ", "RightAngleBracket":"⟩",
  "RightArrow":"→", "RightArrowBar":"⇥", "RightArrowLeftArrow":"⇄", "RightCeiling":"⌉", "RightDoubleBracket":"⟧", "RightDownTeeVector":"⥝",
  "RightDownVector":"⇂", "RightDownVectorBar":"⥕", "RightFloor":"⌋", "RightTee":"⊢", "RightTeeArrow":"↦", "RightTeeVector":"⥛",
  "RightTriangle":"⊳", "RightTriangleBar":"⧐", "RightTriangleEqual":"⊵", "RightUpDownVector":"⥏", "RightUpTeeVector":"⥜", "RightUpVector":"↾",
  "RightUpVectorBar":"⥔", "RightVector":"⇀", "RightVectorBar":"⥓", "Rightarrow":"⇒", "Ropf":"ℝ", "RoundImplies":"⥰",
  "Rrightarrow":"⇛", "Rscr":"ℛ", "Rsh":"↱", "RuleDelayed":"⧴", "SHCHcy":"Щ", "SHcy":"Ш",
  "SOFTcy":"Ь", "Sacute":"Ś", "Sc":"⪼", "Scaron":"Š", "Scedil":"Ş", "Scirc":"Ŝ",
  "Scy":"С", "Sfr":"𝔖", "ShortDownArrow":"↓", "ShortLeftArrow":"←", "ShortRightArrow":"→", "ShortUpArrow":"↑",
  "Sigma":"Σ", "SmallCircle":"∘", "Sopf":"𝕊", "Sqrt":"√", "Square":"□", "SquareIntersection":"⊓",
  "SquareSubset":"⊏", "SquareSubsetEqual":"⊑", "SquareSuperset":"⊐", "SquareSupersetEqual":"⊒", "SquareUnion":"⊔", "Sscr":"𝒮",
  "Star":"⋆", "Sub":"⋐", "Subset":"⋐", "SubsetEqual":"⊆", "Succeeds":"≻", "SucceedsEqual":"⪰",
  "SucceedsSlantEqual":"≽", "SucceedsTilde":"≿", "SuchThat":"∋", "Sum":"∑", "Sup":"⋑", "Superset":"⊃",
  "SupersetEqual":"⊇", "Supset":"⋑", "THORN":"Þ", "TRADE":"™", "TSHcy":"Ћ", "TScy":"Ц",
  "Tab":"\t", "Tau":"Τ", "Tcaron":"Ť", "Tcedil":"Ţ", "Tcy":"Т", "Tfr":"𝔗",
  "Therefore":"∴", "Theta":"Θ", "ThickSpace":"  ", "ThinSpace":" ", "Tilde":"∼", "TildeEqual":"≃",
  "TildeFullEqual":"≅", "TildeTilde":"≈", "Topf":"𝕋", "TripleDot":"⃛", "Tscr":"𝒯", "Tstrok":"Ŧ",
  "Uacute":"Ú", "Uarr":"↟", "Uarrocir":"⥉", "Ubrcy":"Ў", "Ubreve":"Ŭ", "Ucirc":"Û",
  "Ucy":"У", "Udblac":"Ű", "Ufr":"𝔘", "Ugrave":"Ù", "Umacr":"Ū", "UnderBar":"_",
  "UnderBrace":"⏟", "UnderBracket":"⎵", "UnderParenthesis":"⏝", "Union":"⋃", "UnionPlus":"⊎", "Uogon":"Ų",
  "Uopf":"𝕌", "UpArrow":"↑", "UpArrowBar":"⤒", "UpArrowDownArrow":"⇅", "UpDownArrow":"↕", "UpEquilibrium":"⥮",
  "UpTee":"⊥", "UpTeeArrow":"↥", "Uparrow":"⇑", "Updownarrow":"⇕", "UpperLeftArrow":"↖", "UpperRightArrow":"↗",
  "Upsi":"ϒ", "Upsilon":"Υ", "Uring":"Ů", "Uscr":"𝒰", "Utilde":"Ũ", "Uuml":"Ü",
  "VDash":"⊫", "Vbar":"⫫", "Vcy":"В", "Vdash":"⊩", "Vdashl":"⫦", "Vee":"⋁",
  "Verbar":"‖", "Vert":"‖", "VerticalBar":"∣", "VerticalLine":"|", "VerticalSeparator":"❘", "VerticalTilde":"≀",
  "VeryThinSpace":" ", "Vfr":"𝔙", "Vopf":"𝕍", "Vscr":"𝒱", "Vvdash":"⊪", "Wcirc":"Ŵ",
  "Wedge":"⋀", "Wfr":"𝔚", "Wopf":"𝕎", "Wscr":"𝒲", "Xfr":"𝔛", "Xi":"Ξ",
  "Xopf":"𝕏", "Xscr":"𝒳", "YAcy":"Я", "YIcy":"Ї", "YUcy":"Ю", "Yacute":"Ý",
  "Ycirc":"Ŷ", "Ycy":"Ы", "Yfr":"𝔜", "Yopf":"𝕐", "Yscr":"𝒴", "Yuml":"Ÿ",
  "ZHcy":"Ж", "Zacute":"Ź", "Zcaron":"Ž", "Zcy":"З", "Zdot":"Ż", "ZeroWidthSpace":"​",
  "Zeta":"Ζ", "Zfr":"ℨ", "Zopf":"ℤ", "Zscr":"𝒵", "aacute":"á", "abreve":"ă",
  "ac":"∾", "acE":"∾̳", "acd":"∿", "acirc":"â", "acute":"´", "acy":"а",
  "aelig":"æ", "af":"⁡", "afr":"𝔞", "agrave":"à", "alefsym":"ℵ", "aleph":"ℵ",
  "alpha":"α", "amacr":"ā", "amalg":"⨿", "amp":"&", "and":"∧", "andand":"⩕",
  "andd":"⩜", "andslope":"⩘", "andv":"⩚", "ang":"∠", "ange":"⦤", "angle":"∠",
  "angmsd":"∡", "angmsdaa":"⦨", "angmsdab":"⦩", "angmsdac":"⦪", "angmsdad":"⦫", "angmsdae":"⦬",
  "angmsdaf":"⦭", "angmsdag":"⦮", "angmsdah":"⦯", "angrt":"∟", "angrtvb":"⊾", "angrtvbd":"⦝",
  "angsph":"∢", "angst":"Å", "angzarr":"⍼", "aogon":"ą", "aopf":"𝕒", "ap":"≈",
  "apE":"⩰", "apacir":"⩯", "ape":"≊", "apid":"≋", "apos":"'", "approx":"≈",
  "approxeq":"≊", "aring":"å", "ascr":"𝒶", "ast":"*", "asymp":"≈", "asympeq":"≍",
  "atilde":"ã", "auml":"ä", "awconint":"∳", "awint":"⨑", "bNot":"⫭", "backcong":"≌",
  "backepsilon":"϶", "backprime":"‵", "backsim":"∽", "backsimeq":"⋍", "barvee":"⊽", "barwed":"⌅",
  "barwedge":"⌅", "bbrk":"⎵", "bbrktbrk":"⎶", "bcong":"≌", "bcy":"б", "bdquo":"„",
  "becaus":"∵", "because":"∵", "bemptyv":"⦰", "bepsi":"϶", "bernou":"ℬ", "beta":"β",
  "beth":"ℶ", "between":"≬", "bfr":"𝔟", "bigcap":"⋂", "bigcirc":"◯", "bigcup":"⋃",
  "bigodot":"⨀", "bigoplus":"⨁", "bigotimes":"⨂", "bigsqcup":"⨆", "bigstar":"★", "bigtriangledown":"▽",
  "bigtriangleup":"△", "biguplus":"⨄", "bigvee":"⋁", "bigwedge":"⋀", "bkarow":"⤍", "blacklozenge":"⧫",
  "blacksquare":"▪", "blacktriangle":"▴", "blacktriangledown":"▾", "blacktriangleleft":"◂", "blacktriangleright":"▸", "blank":"␣",
  "blk12":"▒", "blk14":"░", "blk34":"▓", "block":"█", "bne":"=⃥", "bnequiv":"≡⃥",
  "bnot":"⌐", "bopf":"𝕓", "bot":"⊥", "bottom":"⊥", "bowtie":"⋈", "boxDL":"╗",
  "boxDR":"╔", "boxDl":"╖", "boxDr":"╓", "boxH":"═", "boxHD":"╦", "boxHU":"╩",
  "boxHd":"╤", "boxHu":"╧", "boxUL":"╝", "boxUR":"╚", "boxUl":"╜", "boxUr":"╙",
  "boxV":"║", "boxVH":"╬", "boxVL":"╣", "boxVR":"╠", "boxVh":"╫", "boxVl":"╢",
  "boxVr":"╟", "boxbox":"⧉", "boxdL":"╕", "boxdR":"╒", "boxdl":"┐", "boxdr":"┌",
  "boxh":"─", "boxhD":"╥", "boxhU":"╨", "boxhd":"┬", "boxhu":"┴", "boxminus":"⊟",
  "boxplus":"⊞", "boxtimes":"⊠", "boxuL":"╛", "boxuR":"╘", "boxul":"┘", "boxur":"└",
  "boxv":"│", "boxvH":"╪", "boxvL":"╡", "boxvR":"╞", "boxvh":"┼", "boxvl":"┤",
  "boxvr":"├", "bprime":"‵", "breve":"˘", "brvbar":"¦", "bscr":"𝒷", "bsemi":"⁏",
  "bsim":"∽", "bsime":"⋍", "bsol":"\\", "bsolb":"⧅", "bsolhsub":"⟈", "bull":"•",
  "bullet":"•", "bump":"≎", "bumpE":"⪮", "bumpe":"≏", "bumpeq":"≏", "cacute":"ć",
  "cap":"∩", "capand":"⩄", "capbrcup":"⩉", "capcap":"⩋", "capcup":"⩇", "capdot":"⩀",
  "caps":"∩︀", "caret":"⁁", "caron":"ˇ", "ccaps":"⩍", "ccaron":"č", "ccedil":"ç",
  "ccirc":"ĉ", "ccups":"⩌", "ccupssm":"⩐", "cdot":"ċ", "cedil":"¸", "cemptyv":"⦲",
  "cent":"¢", "centerdot":"·", "cfr":"𝔠", "chcy":"ч", "check":"✓", "checkmark":"✓",
  "chi":"χ", "cir":"○", "cirE":"⧃", "circ":"ˆ", "circeq":"≗", "circlearrowleft":"↺",
  "circlearrowright":"↻", "circledR":"®", "circledS":"Ⓢ", "circledast":"⊛", "circledcirc":"⊚", "circleddash":"⊝",
  "cire":"≗", "cirfnint":"⨐", "cirmid":"⫯", "cirscir":"⧂", "clubs":"♣", "clubsuit":"♣",
  "colon":":", "colone":"≔", "coloneq":"≔", "comma":",", "commat":"@", "comp":"∁",
  "compfn":"∘", "complement":"∁", "complexes":"ℂ", "cong":"≅", "congdot":"⩭", "conint":"∮",
  "copf":"𝕔", "coprod":"∐", "copy":"©", "copysr":"℗", "crarr":"↵", "cross":"✗",
  "cscr":"𝒸", "csub":"⫏", "csube":"⫑", "csup":"⫐", "csupe":"⫒", "ctdot":"⋯",
  "cudarrl":"⤸", "cudarrr":"⤵", "cuepr":"⋞", "cuesc":"⋟", "cularr":"↶", "cularrp":"⤽",
  "cup":"∪", "cupbrcap":"⩈", "cupcap":"⩆", "cupcup":"⩊", "cupdot":"⊍", "cupor":"⩅",
  "cups":"∪︀", "curarr":"↷", "curarrm":"⤼", "curlyeqprec":"⋞", "curlyeqsucc":"⋟", "curlyvee":"⋎",
  "curlywedge":"⋏", "curren":"¤", "curvearrowleft":"↶", "curvearrowright":"↷", "cuvee":"⋎", "cuwed":"⋏",
  "cwconint":"∲", "cwint":"∱", "cylcty":"⌭", "dArr":"⇓", "dHar":"⥥", "dagger":"†",
  "daleth":"ℸ", "darr":"↓", "dash":"‐", "dashv":"⊣", "dbkarow":"⤏", "dblac":"˝",
  "dcaron":"ď", "dcy":"д", "dd":"ⅆ", "ddagger":"‡", "ddarr":"⇊", "ddotseq":"⩷",
  "deg":"°", "delta":"δ", "demptyv":"⦱", "dfisht":"⥿", "dfr":"𝔡", "dharl":"⇃",
  "dharr":"⇂", "diam":"⋄", "diamond":"⋄", "diamondsuit":"♦", "diams":"♦", "die":"¨",
  "digamma":"ϝ", "disin":"⋲", "div":"÷", "divide":"÷", "divideontimes":"⋇", "divonx":"⋇",
  "djcy":"ђ", "dlcorn":"⌞", "dlcrop":"⌍", "dollar":"$", "dopf":"𝕕", "dot":"˙",
  "doteq":"≐", "doteqdot":"≑", "dotminus":"∸", "dotplus":"∔", "dotsquare":"⊡", "doublebarwedge":"⌆",
  "downarrow":"↓", "downdownarrows":"⇊", "downharpoonleft":"⇃", "downharpoonright":"⇂", "drbkarow":"⤐", "drcorn":"⌟",
  "drcrop":"⌌", "dscr":"𝒹", "dscy":"ѕ", "dsol":"⧶", "dstrok":"đ", "dtdot":"⋱",
  "dtri":"▿", "dtrif":"▾", "duarr":"⇵", "duhar":"⥯", "dwangle":"⦦", "dzcy":"џ",
  "dzigrarr":"⟿", "eDDot":"⩷", "eDot":"≑", "eacute":"é", "easter":"⩮", "ecaron":"ě",
  "ecir":"≖", "ecirc":"ê", "ecolon":"≕", "ecy":"э", "edot":"ė", "ee":"ⅇ",
  "efDot":"≒", "efr":"𝔢", "eg":"⪚", "egrave":"è", "egs":"⪖", "egsdot":"⪘",
  "el":"⪙", "elinters":"⏧", "ell":"ℓ", "els":"⪕", "elsdot":"⪗", "emacr":"ē",
  "empty":"∅", "emptyset":"∅", "emptyv":"∅", "emsp":" ", "emsp13":" ", "emsp14":" ",
  "eng":"ŋ", "ensp":" ", "eogon":"ę", "eopf":"𝕖", "epar":"⋕", "eparsl":"⧣",
  "eplus":"⩱", "epsi":"ε", "epsilon":"ε", "epsiv":"ϵ", "eqcirc":"≖", "eqcolon":"≕",
  "eqsim":"≂", "eqslantgtr":"⪖", "eqslantless":"⪕", "equals":"=", "equest":"≟", "equiv":"≡",
  "equivDD":"⩸", "eqvparsl":"⧥", "erDot":"≓", "erarr":"⥱", "escr":"ℯ", "esdot":"≐",
  "esim":"≂", "eta":"η", "eth":"ð", "euml":"ë", "euro":"€", "excl":"!",
  "exist":"∃", "expectation":"ℰ", "exponentiale":"ⅇ", "fallingdotseq":"≒", "fcy":"ф", "female":"♀",
  "ffilig":"ﬃ", "fflig":"ﬀ", "ffllig":"ﬄ", "ffr":"𝔣", "filig":"ﬁ", "fjlig":"fj",
  "flat":"♭", "fllig":"ﬂ", "fltns":"▱", "fnof":"ƒ", "fopf":"𝕗", "forall":"∀",
  "fork":"⋔", "forkv":"⫙", "fpartint":"⨍", "frac12":"½", "frac13":"⅓", "frac14":"¼",
  "frac15":"⅕", "frac16":"⅙", "frac18":"⅛", "frac23":"⅔", "frac25":"⅖", "frac34":"¾",
  "frac35":"⅗", "frac38":"⅜", "frac45":"⅘", "frac56":"⅚", "frac58":"⅝", "frac78":"⅞",
  "frasl":"⁄", "frown":"⌢", "fscr":"𝒻", "gE":"≧", "gEl":"⪌", "gacute":"ǵ",
  "gamma":"γ", "gammad":"ϝ", "gap":"⪆", "gbreve":"ğ", "gcirc":"ĝ", "gcy":"г",
  "gdot":"ġ", "ge":"≥", "gel":"⋛", "geq":"≥", "geqq":"≧", "geqslant":"⩾",
  "ges":"⩾", "gescc":"⪩", "gesdot":"⪀", "gesdoto":"⪂", "gesdotol":"⪄", "gesl":"⋛︀",
  "gesles":"⪔", "gfr":"𝔤", "gg":"≫", "ggg":"⋙", "gimel":"ℷ", "gjcy":"ѓ",
  "gl":"≷", "glE":"⪒", "gla":"⪥", "glj":"⪤", "gnE":"≩", "gnap":"⪊",
  "gnapprox":"⪊", "gne":"⪈", "gneq":"⪈", "gneqq":"≩", "gnsim":"⋧", "gopf":"𝕘",
  "grave":"`", "gscr":"ℊ", "gsim":"≳", "gsime":"⪎", "gsiml":"⪐", "gt":">",
  "gtcc":"⪧", "gtcir":"⩺", "gtdot":"⋗", "gtlPar":"⦕", "gtquest":"⩼", "gtrapprox":"⪆",
  "gtrarr":"⥸", "gtrdot":"⋗", "gtreqless":"⋛", "gtreqqless":"⪌", "gtrless":"≷", "gtrsim":"≳",
  "gvertneqq":"≩︀", "gvnE":"≩︀", "hArr":"⇔", "hairsp":" ", "half":"½", "hamilt":"ℋ",
  "hardcy":"ъ", "harr":"↔", "harrcir":"⥈", "harrw":"↭", "hbar":"ℏ", "hcirc":"ĥ",
  "hearts":"♥", "heartsuit":"♥", "hellip":"…", "hercon":"⊹", "hfr":"𝔥", "hksearow":"⤥",
  "hkswarow":"⤦", "hoarr":"⇿", "homtht":"∻", "hookleftarrow":"↩", "hookrightarrow":"↪", "hopf":"𝕙",
  "horbar":"―", "hscr":"𝒽", "hslash":"ℏ", "hstrok":"ħ", "hybull":"⁃", "hyphen":"‐",
  "iacute":"í", "ic":"⁣", "icirc":"î", "icy":"и", "iecy":"е", "iexcl":"¡",
  "iff":"⇔", "ifr":"𝔦", "igrave":"ì", "ii":"ⅈ", "iiiint":"⨌", "iiint":"∭",
  "iinfin":"⧜", "iiota":"℩", "ijlig":"ĳ", "imacr":"ī", "image":"ℑ", "imagline":"ℐ",
  "imagpart":"ℑ", "imath":"ı", "imof":"⊷", "imped":"Ƶ", "in":"∈", "incare":"℅",
  "infin":"∞", "infintie":"⧝", "inodot":"ı", "int":"∫", "intcal":"⊺", "integers":"ℤ",
  "intercal":"⊺", "intlarhk":"⨗", "intprod":"⨼", "iocy":"ё", "iogon":"į", "iopf":"𝕚",
  "iota":"ι", "iprod":"⨼", "iquest":"¿", "iscr":"𝒾", "isin":"∈", "isinE":"⋹",
  "isindot":"⋵", "isins":"⋴", "isinsv":"⋳", "isinv":"∈", "it":"⁢", "itilde":"ĩ",
  "iukcy":"і", "iuml":"ï", "jcirc":"ĵ", "jcy":"й", "jfr":"𝔧", "jmath":"ȷ",
  "jopf":"𝕛", "jscr":"𝒿", "jsercy":"ј", "jukcy":"є", "kappa":"κ", "kappav":"ϰ",
  "kcedil":"ķ", "kcy":"к", "kfr":"𝔨", "kgreen":"ĸ", "khcy":"х", "kjcy":"ќ",
  "kopf":"𝕜", "kscr":"𝓀", "lAarr":"⇚", "lArr":"⇐", "lAtail":"⤛", "lBarr":"⤎",
  "lE":"≦", "lEg":"⪋", "lHar":"⥢", "lacute":"ĺ", "laemptyv":"⦴", "lagran":"ℒ",
  "lambda":"λ", "lang":"⟨", "langd":"⦑", "langle":"⟨", "lap":"⪅", "laquo":"«",
  "larr":"←", "larrb":"⇤", "larrbfs":"⤟", "larrfs":"⤝", "larrhk":"↩", "larrlp":"↫",
  "larrpl":"⤹", "larrsim":"⥳", "larrtl":"↢", "lat":"⪫", "latail":"⤙", "late":"⪭",
  "lates":"⪭︀", "lbarr":"⤌", "lbbrk":"❲", "lbrace":"{", "lbrack":"[", "lbrke":"⦋",
  "lbrksld":"⦏", "lbrkslu":"⦍", "lcaron":"ľ", "lcedil":"ļ", "lceil":"⌈", "lcub":"{",
  "lcy":"л", "ldca":"⤶", "ldquo":"“", "ldquor":"„", "ldrdhar":"⥧", "ldrushar":"⥋",
  "ldsh":"↲", "le":"≤", "leftarrow":"←", "leftarrowtail":"↢", "leftharpoondown":"↽", "leftharpoonup":"↼",
  "leftleftarrows":"⇇", "leftrightarrow":"↔", "leftrightarrows":"⇆", "leftrightharpoons":"⇋", "leftrightsquigarrow":"↭", "leftthreetimes":"⋋",
  "leg":"⋚", "leq":"≤", "leqq":"≦", "leqslant":"⩽", "les":"⩽", "lescc":"⪨",
  "lesdot":"⩿", "lesdoto":"⪁", "lesdotor":"⪃", "lesg":"⋚︀", "lesges":"⪓", "lessapprox":"⪅",
  "lessdot":"⋖", "lesseqgtr":"⋚", "lesseqqgtr":"⪋", "lessgtr":"≶", "lesssim":"≲", "lfisht":"⥼",
  "lfloor":"⌊", "lfr":"𝔩", "lg":"≶", "lgE":"⪑", "lhard":"↽", "lharu":"↼",
  "lharul":"⥪", "lhblk":"▄", "ljcy":"љ", "ll":"≪", "llarr":"⇇", "llcorner":"⌞",
  "llhard":"⥫", "lltri":"◺", "lmidot":"ŀ", "lmoust":"⎰", "lmoustache":"⎰", "lnE":"≨",
  "lnap":"⪉", "lnapprox":"⪉", "lne":"⪇", "lneq":"⪇", "lneqq":"≨", "lnsim":"⋦",
  "loang":"⟬", "loarr":"⇽", "lobrk":"⟦", "longleftarrow":"⟵", "longleftrightarrow":"⟷", "longmapsto":"⟼",
  "longrightarrow":"⟶", "looparrowleft":"↫", "looparrowright":"↬", "lopar":"⦅", "lopf":"𝕝", "loplus":"⨭",
  "lotimes":"⨴", "lowast":"∗", "lowbar":"_", "loz":"◊", "lozenge":"◊", "lozf":"⧫",
  "lpar":"(", "lparlt":"⦓", "lrarr":"⇆", "lrcorner":"⌟", "lrhar":"⇋", "lrhard":"⥭",
  "lrm":"‎", "lrtri":"⊿", "lsaquo":"‹", "lscr":"𝓁", "lsh":"↰", "lsim":"≲",
  "lsime":"⪍", "lsimg":"⪏", "lsqb":"[", "lsquo":"‘", "lsquor":"‚", "lstrok":"ł",
  "lt":"<", "ltcc":"⪦", "ltcir":"⩹", "ltdot":"⋖", "lthree":"⋋", "ltimes":"⋉",
  "ltlarr":"⥶", "ltquest":"⩻", "ltrPar":"⦖", "ltri":"◃", "ltrie":"⊴", "ltrif":"◂",
  "lurdshar":"⥊", "luruhar":"⥦", "lvertneqq":"≨︀", "lvnE":"≨︀", "mDDot":"∺", "macr":"¯",
  "male":"♂", "malt":"✠", "maltese":"✠", "map":"↦", "mapsto":"↦", "mapstodown":"↧",
  "mapstoleft":"↤", "mapstoup":"↥", "marker":"▮", "mcomma":"⨩", "mcy":"м", "mdash":"—",
  "measuredangle":"∡", "mfr":"𝔪", "mho":"℧", "micro":"µ", "mid":"∣", "midast":"*",
  "midcir":"⫰", "middot":"·", "minus":"−", "minusb":"⊟", "minusd":"∸", "minusdu":"⨪",
  "mlcp":"⫛", "mldr":"…", "mnplus":"∓", "models":"⊧", "mopf":"𝕞", "mp":"∓",
  "mscr":"𝓂", "mstpos":"∾", "mu":"μ", "multimap":"⊸", "mumap":"⊸", "nGg":"⋙̸",
  "nGt":"≫⃒", "nGtv":"≫̸", "nLeftarrow":"⇍", "nLeftrightarrow":"⇎", "nLl":"⋘̸", "nLt":"≪⃒",
  "nLtv":"≪̸", "nRightarrow":"⇏", "nVDash":"⊯", "nVdash":"⊮", "nabla":"∇", "nacute":"ń",
  "nang":"∠⃒", "nap":"≉", "napE":"⩰̸", "napid":"≋̸", "napos":"ŉ", "napprox":"≉",
  "natur":"♮", "natural":"♮", "naturals":"ℕ", "nbsp":" ", "nbump":"≎̸", "nbumpe":"≏̸",
  "ncap":"⩃", "ncaron":"ň", "ncedil":"ņ", "ncong":"≇", "ncongdot":"⩭̸", "ncup":"⩂",
  "ncy":"н", "ndash":"–", "ne":"≠", "neArr":"⇗", "nearhk":"⤤", "nearr":"↗",
  "nearrow":"↗", "nedot":"≐̸", "nequiv":"≢", "nesear":"⤨", "nesim":"≂̸", "nexist":"∄",
  "nexists":"∄", "nfr":"𝔫", "ngE":"≧̸", "nge":"≱", "ngeq":"≱", "ngeqq":"≧̸",
  "ngeqslant":"⩾̸", "nges":"⩾̸", "ngsim":"≵", "ngt":"≯", "ngtr":"≯", "nhArr":"⇎",
  "nharr":"↮", "nhpar":"⫲", "ni":"∋", "nis":"⋼", "nisd":"⋺", "niv":"∋",
  "njcy":"њ", "nlArr":"⇍", "nlE":"≦̸", "nlarr":"↚", "nldr":"‥", "nle":"≰",
  "nleftarrow":"↚", "nleftrightarrow":"↮", "nleq":"≰", "nleqq":"≦̸", "nleqslant":"⩽̸", "nles":"⩽̸",
  "nless":"≮", "nlsim":"≴", "nlt":"≮", "nltri":"⋪", "nltrie":"⋬", "nmid":"∤",
  "nopf":"𝕟", "not":"¬", "notin":"∉", "notinE":"⋹̸", "notindot":"⋵̸", "notinva":"∉",
  "notinvb":"⋷", "notinvc":"⋶", "notni":"∌", "notniva":"∌", "notnivb":"⋾", "notnivc":"⋽",
  "npar":"∦", "nparallel":"∦", "nparsl":"⫽⃥", "npart":"∂̸", "npolint":"⨔", "npr":"⊀",
  "nprcue":"⋠", "npre":"⪯̸", "nprec":"⊀", "npreceq":"⪯̸", "nrArr":"⇏", "nrarr":"↛",
  "nrarrc":"⤳̸", "nrarrw":"↝̸", "nrightarrow":"↛", "nrtri":"⋫", "nrtrie":"⋭", "nsc":"⊁",
  "nsccue":"⋡", "nsce":"⪰̸", "nscr":"𝓃", "nshortmid":"∤", "nshortparallel":"∦", "nsim":"≁",
  "nsime":"≄", "nsimeq":"≄", "nsmid":"∤", "nspar":"∦", "nsqsube":"⋢", "nsqsupe":"⋣",
  "nsub":"⊄", "nsubE":"⫅̸", "nsube":"⊈", "nsubset":"⊂⃒", "nsubseteq":"⊈", "nsubseteqq":"⫅̸",
  "nsucc":"⊁", "nsucceq":"⪰̸", "nsup":"⊅", "nsupE":"⫆̸", "nsupe":"⊉", "nsupset":"⊃⃒",
  "nsupseteq":"⊉", "nsupseteqq":"⫆̸", "ntgl":"≹", "ntilde":"ñ", "ntlg":"≸", "ntriangleleft":"⋪",
  "ntrianglelefteq":"⋬", "ntriangleright":"⋫", "ntrianglerighteq":"⋭", "nu":"ν", "num":"#", "numero":"№",
  "numsp":" ", "nvDash":"⊭", "nvHarr":"⤄", "nvap":"≍⃒", "nvdash":"⊬", "nvge":"≥⃒",
  "nvgt":">⃒", "nvinfin":"⧞", "nvlArr":"⤂", "nvle":"≤⃒", "nvlt":"<⃒", "nvltrie":"⊴⃒",
  "nvrArr":"⤃", "nvrtrie":"⊵⃒", "nvsim":"∼⃒", "nwArr":"⇖", "nwarhk":"⤣", "nwarr":"↖",
  "nwarrow":"↖", "nwnear":"⤧", "oS":"Ⓢ", "oacute":"ó", "oast":"⊛", "ocir":"⊚",
  "ocirc":"ô", "ocy":"о", "odash":"⊝", "odblac":"ő", "odiv":"⨸", "odot":"⊙",
  "odsold":"⦼", "oelig":"œ", "ofcir":"⦿", "ofr":"𝔬", "ogon":"˛", "ograve":"ò",
  "ogt":"⧁", "ohbar":"⦵", "ohm":"Ω", "oint":"∮", "olarr":"↺", "olcir":"⦾",
  "olcross":"⦻", "oline":"‾", "olt":"⧀", "omacr":"ō", "omega":"ω", "omicron":"ο",
  "omid":"⦶", "ominus":"⊖", "oopf":"𝕠", "opar":"⦷", "operp":"⦹", "oplus":"⊕",
  "or":"∨", "orarr":"↻", "ord":"⩝", "order":"ℴ", "orderof":"ℴ", "ordf":"ª",
  "ordm":"º", "origof":"⊶", "oror":"⩖", "orslope":"⩗", "orv":"⩛", "oscr":"ℴ",
  "oslash":"ø", "osol":"⊘", "otilde":"õ", "otimes":"⊗", "otimesas":"⨶", "ouml":"ö",
  "ovbar":"⌽", "par":"∥", "para":"¶", "parallel":"∥", "parsim":"⫳", "parsl":"⫽",
  "part":"∂", "pcy":"п", "percnt":"%", "period":".", "permil":"‰", "perp":"⊥",
  "pertenk":"‱", "pfr":"𝔭", "phi":"φ", "phiv":"ϕ", "phmmat":"ℳ", "phone":"☎",
  "pi":"π", "pitchfork":"⋔", "piv":"ϖ", "planck":"ℏ", "planckh":"ℎ", "plankv":"ℏ",
  "plus":"+", "plusacir":"⨣", "plusb":"⊞", "pluscir":"⨢", "plusdo":"∔", "plusdu":"⨥",
  "pluse":"⩲", "plusmn":"±", "plussim":"⨦", "plustwo":"⨧", "pm":"±", "pointint":"⨕",
  "popf":"𝕡", "pound":"£", "pr":"≺", "prE":"⪳", "prap":"⪷", "prcue":"≼",
  "pre":"⪯", "prec":"≺", "precapprox":"⪷", "preccurlyeq":"≼", "preceq":"⪯", "precnapprox":"⪹",
  "precneqq":"⪵", "precnsim":"⋨", "precsim":"≾", "prime":"′", "primes":"ℙ", "prnE":"⪵",
  "prnap":"⪹", "prnsim":"⋨", "prod":"∏", "profalar":"⌮", "profline":"⌒", "profsurf":"⌓",
  "prop":"∝", "propto":"∝", "prsim":"≾", "prurel":"⊰", "pscr":"𝓅", "psi":"ψ",
  "puncsp":" ", "qfr":"𝔮", "qint":"⨌", "qopf":"𝕢", "qprime":"⁗", "qscr":"𝓆",
  "quaternions":"ℍ", "quatint":"⨖", "quest":"?", "questeq":"≟", "quot":"\"", "rAarr":"⇛",
  "rArr":"⇒", "rAtail":"⤜", "rBarr":"⤏", "rHar":"⥤", "race":"∽̱", "racute":"ŕ",
  "radic":"√", "raemptyv":"⦳", "rang":"⟩", "rangd":"⦒", "range":"⦥", "rangle":"⟩",
  "raquo":"»", "rarr":"→", "rarrap":"⥵", "rarrb":"⇥", "rarrbfs":"⤠", "rarrc":"⤳",
  "rarrfs":"⤞", "rarrhk":"↪", "rarrlp":"↬", "rarrpl":"⥅", "rarrsim":"⥴", "rarrtl":"↣",
  "rarrw":"↝", "ratail":"⤚", "ratio":"∶", "rationals":"ℚ", "rbarr":"⤍", "rbbrk":"❳",
  "rbrace":"}", "rbrack":"]", "rbrke":"⦌", "rbrksld":"⦎", "rbrkslu":"⦐", "rcaron":"ř",
  "rcedil":"ŗ", "rceil":"⌉", "rcub":"}", "rcy":"р", "rdca":"⤷", "rdldhar":"⥩",
  "rdquo":"”", "rdquor":"”", "rdsh":"↳", "real":"ℜ", "realine":"ℛ", "realpart":"ℜ",
  "reals":"ℝ", "rect":"▭", "reg":"®", "rfisht":"⥽", "rfloor":"⌋", "rfr":"𝔯",
  "rhard":"⇁", "rharu":"⇀", "rharul":"⥬", "rho":"ρ", "rhov":"ϱ", "rightarrow":"→",
  "rightarrowtail":"↣", "rightharpoondown":"⇁", "rightharpoonup":"⇀", "rightleftarrows":"⇄", "rightleftharpoons":"⇌", "rightrightarrows":"⇉",
  "rightsquigarrow":"↝", "rightthreetimes":"⋌", "ring":"˚", "risingdotseq":"≓", "rlarr":"⇄", "rlhar":"⇌",
  "rlm":"‏", "rmoust":"⎱", "rmoustache":"⎱", "rnmid":"⫮", "roang":"⟭", "roarr":"⇾",
  "robrk":"⟧", "ropar":"⦆", "ropf":"𝕣", "roplus":"⨮", "rotimes":"⨵", "rpar":")",
  "rpargt":"⦔", "rppolint":"⨒", "rrarr":"⇉", "rsaquo":"›", "rscr":"𝓇", "rsh":"↱",
  "rsqb":"]", "rsquo":"’", "rsquor":"’", "rthree":"⋌", "rtimes":"⋊", "rtri":"▹",
  "rtrie":"⊵", "rtrif":"▸", "rtriltri":"⧎", "ruluhar":"⥨", "rx":"℞", "sacute":"ś",
  "sbquo":"‚", "sc":"≻", "scE":"⪴", "scap":"⪸", "scaron":"š", "sccue":"≽",
  "sce":"⪰", "scedil":"ş", "scirc":"ŝ", "scnE":"⪶", "scnap":"⪺", "scnsim":"⋩",
  "scpolint":"⨓", "scsim":"≿", "scy":"с", "sdot":"⋅", "sdotb":"⊡", "sdote":"⩦",
  "seArr":"⇘", "searhk":"⤥", "searr":"↘", "searrow":"↘", "sect":"§", "semi":";",
  "seswar":"⤩", "setminus":"∖", "setmn":"∖", "sext":"✶", "sfr":"𝔰", "sfrown":"⌢",
  "sharp":"♯", "shchcy":"щ", "shcy":"ш", "shortmid":"∣", "shortparallel":"∥", "shy":"­",
  "sigma":"σ", "sigmaf":"ς", "sigmav":"ς", "sim":"∼", "simdot":"⩪", "sime":"≃",
  "simeq":"≃", "simg":"⪞", "simgE":"⪠", "siml":"⪝", "simlE":"⪟", "simne":"≆",
  "simplus":"⨤", "simrarr":"⥲", "slarr":"←", "smallsetminus":"∖", "smashp":"⨳", "smeparsl":"⧤",
  "smid":"∣", "smile":"⌣", "smt":"⪪", "smte":"⪬", "smtes":"⪬︀", "softcy":"ь",
  "sol":"/", "solb":"⧄", "solbar":"⌿", "sopf":"𝕤", "spades":"♠", "spadesuit":"♠",
  "spar":"∥", "sqcap":"⊓", "sqcaps":"⊓︀", "sqcup":"⊔", "sqcups":"⊔︀", "sqsub":"⊏",
  "sqsube":"⊑", "sqsubset":"⊏", "sqsubseteq":"⊑", "sqsup":"⊐", "sqsupe":"⊒", "sqsupset":"⊐",
  "sqsupseteq":"⊒", "squ":"□", "square":"□", "squarf":"▪", "squf":"▪", "srarr":"→",
  "sscr":"𝓈", "ssetmn":"∖", "ssmile":"⌣", "sstarf":"⋆", "star":"☆", "starf":"★",
  "straightepsilon":"ϵ", "straightphi":"ϕ", "strns":"¯", "sub":"⊂", "subE":"⫅", "subdot":"⪽",
  "sube":"⊆", "subedot":"⫃", "submult":"⫁", "subnE":"⫋", "subne":"⊊", "subplus":"⪿",
  "subrarr":"⥹", "subset":"⊂", "subseteq":"⊆", "subseteqq":"⫅", "subsetneq":"⊊", "subsetneqq":"⫋",
  "subsim":"⫇", "subsub":"⫕", "subsup":"⫓", "succ":"≻", "succapprox":"⪸", "succcurlyeq":"≽",
  "succeq":"⪰", "succnapprox":"⪺", "succneqq":"⪶", "succnsim":"⋩", "succsim":"≿", "sum":"∑",
  "sung":"♪", "sup":"⊃", "sup1":"¹", "sup2":"²", "sup3":"³", "supE":"⫆",
  "supdot":"⪾", "supdsub":"⫘", "supe":"⊇", "supedot":"⫄", "suphsol":"⟉", "suphsub":"⫗",
  "suplarr":"⥻", "supmult":"⫂", "supnE":"⫌", "supne":"⊋", "supplus":"⫀", "supset":"⊃",
  "supseteq":"⊇", "supseteqq":"⫆", "supsetneq":"⊋", "supsetneqq":"⫌", "supsim":"⫈", "supsub":"⫔",
  "supsup":"⫖", "swArr":"⇙", "swarhk":"⤦", "swarr":"↙", "swarrow":"↙", "swnwar":"⤪",
  "szlig":"ß", "target":"⌖", "tau":"τ", "tbrk":"⎴", "tcaron":"ť", "tcedil":"ţ",
  "tcy":"т", "tdot":"⃛", "telrec":"⌕", "tfr":"𝔱", "there4":"∴", "therefore":"∴",
  "theta":"θ", "thetasym":"ϑ", "thetav":"ϑ", "thickapprox":"≈", "thicksim":"∼", "thinsp":" ",
  "thkap":"≈", "thksim":"∼", "thorn":"þ", "tilde":"˜", "times":"×", "timesb":"⊠",
  "timesbar":"⨱", "timesd":"⨰", "tint":"∭", "toea":"⤨", "top":"⊤", "topbot":"⌶",
  "topcir":"⫱", "topf":"𝕥", "topfork":"⫚", "tosa":"⤩", "tprime":"‴", "trade":"™",
  "triangle":"▵", "triangledown":"▿", "triangleleft":"◃", "trianglelefteq":"⊴", "triangleq":"≜", "triangleright":"▹",
  "trianglerighteq":"⊵", "tridot":"◬", "trie":"≜", "triminus":"⨺", "triplus":"⨹", "trisb":"⧍",
  "tritime":"⨻", "trpezium":"⏢", "tscr":"𝓉", "tscy":"ц", "tshcy":"ћ", "tstrok":"ŧ",
  "twixt":"≬", "twoheadleftarrow":"↞", "twoheadrightarrow":"↠", "uArr":"⇑", "uHar":"⥣", "uacute":"ú",
  "uarr":"↑", "ubrcy":"ў", "ubreve":"ŭ", "ucirc":"û", "ucy":"у", "udarr":"⇅",
  "udblac":"ű", "udhar":"⥮", "ufisht":"⥾", "ufr":"𝔲", "ugrave":"ù", "uharl":"↿",
  "uharr":"↾", "uhblk":"▀", "ulcorn":"⌜", "ulcorner":"⌜", "ulcrop":"⌏", "ultri":"◸",
  "umacr":"ū", "uml":"¨", "uogon":"ų", "uopf":"𝕦", "uparrow":"↑", "updownarrow":"↕",
  "upharpoonleft":"↿", "upharpoonright":"↾", "uplus":"⊎", "upsi":"υ", "upsih":"ϒ", "upsilon":"υ",
  "upuparrows":"⇈", "urcorn":"⌝", "urcorner":"⌝", "urcrop":"⌎", "uring":"ů", "urtri":"◹",
  "uscr":"𝓊", "utdot":"⋰", "utilde":"ũ", "utri":"▵", "utrif":"▴", "uuarr":"⇈",
  "uuml":"ü", "uwangle":"⦧", "vArr":"⇕", "vBar":"⫨", "vBarv":"⫩", "vDash":"⊨",
  "vangrt":"⦜", "varepsilon":"ϵ", "varkappa":"ϰ", "varnothing":"∅", "varphi":"ϕ", "varpi":"ϖ",
  "varpropto":"∝", "varr":"↕", "varrho":"ϱ", "varsigma":"ς", "varsubsetneq":"⊊︀", "varsubsetneqq":"⫋︀",
  "varsupsetneq":"⊋︀", "varsupsetneqq":"⫌︀", "vartheta":"ϑ", "vartriangleleft":"⊲", "vartriangleright":"⊳", "vcy":"в",
  "vdash":"⊢", "vee":"∨", "veebar":"⊻", "veeeq":"≚", "vellip":"⋮", "verbar":"|",
  "vert":"|", "vfr":"𝔳", "vltri":"⊲", "vnsub":"⊂⃒", "vnsup":"⊃⃒", "vopf":"𝕧",
  "vprop":"∝", "vrtri":"⊳", "vscr":"𝓋", "vsubnE":"⫋︀", "vsubne":"⊊︀", "vsupnE":"⫌︀",
  "vsupne":"⊋︀", "vzigzag":"⦚", "wcirc":"ŵ", "wedbar":"⩟", "wedge":"∧", "wedgeq":"≙",
  "weierp":"℘", "wfr":"𝔴", "wopf":"𝕨", "wp":"℘", "wr":"≀", "wreath":"≀",
  "wscr":"𝓌", "xcap":"⋂", "xcirc":"◯", "xcup":"⋃", "xdtri":"▽", "xfr":"𝔵",
  "xhArr":"⟺", "xharr":"⟷", "xi":"ξ", "xlArr":"⟸", "xlarr":"⟵", "xmap":"⟼",
  "xnis":"⋻", "xodot":"⨀", "xopf":"𝕩", "xoplus":"⨁", "xotime":"⨂", "xrArr":"⟹",
  "xrarr":"⟶", "xscr":"𝓍", "xsqcup":"⨆", "xuplus":"⨄", "xutri":"△", "xvee":"⋁",
  "xwedge":"⋀", "yacute":"ý", "yacy":"я", "ycirc":"ŷ", "ycy":"ы", "yen":"¥",
  "yfr":"𝔶", "yicy":"ї", "yopf":"𝕪", "yscr":"𝓎", "yucy":"ю", "yuml":"ÿ",
  "zacute":"ź", "zcaron":"ž", "zcy":"з", "zdot":"ż", "zeetrf":"ℨ", "zeta":"ζ",
  "zfr":"𝔷", "zhcy":"ж", "zigrarr":"⇝", "zopf":"𝕫", "zscr":"𝓏", "zwj":"‍",
  "zwnj":"‌",
};

// Named references HTML allows without a trailing semicolon (the legacy
// set). In text they decode even when more letters follow, so "&notit;"
// is the not sign plus "it;", exactly as a browser reads it. Inside an
// attribute value a browser does not decode them when the next character
// is alphanumeric or "=", which keeps "?a=1&copy=2" intact.
const LEGACY_ENTITIES = new Set(
  (
    "AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil " +
    "ETH Eacute Ecirc Egrave Euml GT Iacute Icirc Igrave Iuml " +
    "LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG " +
    "THORN Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute aelig " +
    "agrave amp aring atilde auml brvbar ccedil cedil cent copy " +
    "curren deg divide eacute ecirc egrave eth euml frac12 frac14 " +
    "frac34 gt iacute icirc iexcl igrave iquest iuml laquo lt " +
    "macr micro middot nbsp not ntilde oacute ocirc ograve ordf " +
    "ordm oslash otilde ouml para plusmn pound quot raquo reg " +
    "sect shy sup1 sup2 sup3 szlig thorn times uacute ucirc " +
    "ugrave uml uuml yacute yen yuml"
  ).split(" "),
);

// Numeric references in the C1 range are remapped through the
// windows-1252 table by browsers: "&#128;" is the euro sign, not a
// control character. Entries HTML leaves unmapped stay as themselves.
const C1_REMAP: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
  0x9e: 0x017e, 0x9f: 0x0178,
};

export function decodeEntities(s: string, inAttribute = false): string {
  // Numeric entities naming an invalid code point decode to U+FFFD, the
  // replacement character, exactly as browsers handle them: NUL, code
  // points above U+10FFFF (String.fromCodePoint would throw a
  // RangeError) and the surrogate range U+D800 to U+DFFF, which would
  // otherwise emit a lone surrogate and corrupt downstream UTF-8 and
  // JSON (Q-ADV-5, Q-ADV-6).
  const fromCodePoint = (n: number): string => {
    if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return "�";
    if (n >= 0xd800 && n <= 0xdfff) return "�";
    return String.fromCodePoint(C1_REMAP[n] ?? n);
  };
  // ONE pass over the text: the replacement text is never rescanned, so a
  // literal "&#38;lt;" (an author writing about the &lt; entity) decodes
  // to "&lt;" and stops there instead of double-decoding to "<".
  // The semicolon is optional for numeric references and for the legacy
  // named set, matching browser behaviour; unknown names stay literal.
  return s.replace(
    /&(?:#(\d+);?|#[xX]([0-9a-fA-F]+);?|([a-zA-Z][a-zA-Z0-9]*)(;?))/g,
    (m, dec: string | undefined, hex: string | undefined, name: string | undefined, semi: string | undefined, offset: number, whole: string) => {
      if (dec !== undefined) return fromCodePoint(Number(dec));
      if (hex !== undefined) return fromCodePoint(parseInt(hex, 16));
      if (name === undefined) return m;
      // Exact case first (&Dagger; differs from &dagger;), then lowercase.
      const full = ENTITIES[name] ?? ENTITIES[name.toLowerCase()];
      if (semi === ";" && full !== undefined) return full;
      // No semicolon: only the legacy set decodes, and the longest
      // legacy prefix wins, so "&notit;" decodes "&not" and leaves
      // "it;". Try the whole name first, then shorter prefixes.
      for (let len = name.length; len >= 2; len--) {
        const prefix = name.slice(0, len);
        if (!LEGACY_ENTITIES.has(prefix)) continue;
        const rest = name.slice(len) + (semi === ";" && len < name.length ? ";" : "");
        const after = whole[offset + 1 + len] ?? "";
        if (inAttribute && /[a-zA-Z0-9=]/.test(after)) return m;
        const value = ENTITIES[prefix] ?? ENTITIES[prefix.toLowerCase()];
        if (value !== undefined) return value + rest;
      }
      return m;
    },
  );
}

// One headed section of a page: the fragment id a browser jumps to, the
// heading text, and where that heading starts in the extracted text.
// Search uses the offset to tell which section a match sits in, so a
// result link can land on the section instead of the top of a long page.
export interface PageSection {
  id: string;
  heading: string;
  offset: number;
}

export interface ExtractedPage {
  title: string;
  headings: string;
  text: string;
  links: string[];
  sections: PageSection[];
}

// ---------- a small tag scanner ----------
// Regex HTML parsing loses content in known ways: a ">" inside an
// attribute value ends the tag early, "<scripts>" is read as a script,
// a comment holding "<script>" deletes real content, and nested blocks
// end at the first close tag. This scanner walks tags in order,
// respecting quoted attribute values, comments and raw-text elements,
// and matches close tags by depth. It is still not a full HTML parser:
// it does not build a tree, fix up misnested markup, or run the
// adoption agency algorithm. What it guarantees is that text is only
// dropped inside elements that are actually opened and closed.

interface Tag {
  name: string; // lowercased tag name, "" for comments and declarations
  closing: boolean;
  selfClosing: boolean;
  attrs: string; // raw attribute text between the name and ">"
  start: number; // index of "<"
  end: number; // index just past ">"
}

const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title"]);

// Parse the tag starting at html[lt] === "<", or return null when the
// "<" is literal text ("a < b > c" is not a tag).
function parseTag(html: string, lt: number): Tag | null {
  if (html.startsWith("<!--", lt)) {
    const close = html.indexOf("-->", lt + 4);
    return {
      name: "",
      closing: false,
      selfClosing: true,
      attrs: "",
      start: lt,
      end: close < 0 ? html.length : close + 3,
    };
  }
  let i = lt + 1;
  let closing = false;
  if (html[i] === "/") {
    closing = true;
    i++;
  } else if (html[i] === "!" || html[i] === "?") {
    // Declaration, doctype or processing instruction: skip to ">".
    const close = html.indexOf(">", i);
    if (close < 0) return null;
    return { name: "", closing: false, selfClosing: true, attrs: "", start: lt, end: close + 1 };
  }
  const nameMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(html.slice(i, i + 64));
  if (!nameMatch) return null;
  const name = nameMatch[0].toLowerCase();
  i += nameMatch[0].length;
  // The character after the name must end it: "<scripts>" is a scripts
  // element, not a script, and "<mainland>" is not a main.
  const after = html[i] ?? "";
  if (after !== "" && !/[\s/>]/.test(after)) return null;
  // Scan to the closing ">", respecting quoted attribute values.
  const attrsStart = i;
  let quote = "";
  while (i < html.length) {
    const ch = html[i] ?? "";
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      const attrs = html.slice(attrsStart, i);
      return {
        name,
        closing,
        selfClosing: /\/\s*$/.test(attrs),
        attrs,
        start: lt,
        end: i + 1,
      };
    }
    i++;
  }
  return null; // unterminated tag: literal text
}

// Find the close tag matching an element opened at `open`, counting
// nested elements of the same name. Raw-text and comment content is
// skipped so a "</nav>" inside a script string does not close the nav.
// Returns the index of the matching close tag's "<", and where it ends,
// or null when the element is never closed.
function findClose(
  html: string,
  open: Tag,
): { start: number; end: number } | null {
  if (RAW_TEXT_TAGS.has(open.name)) {
    const re = new RegExp(`</${open.name}(?=[\\s/>])[^>]*>`, "gi");
    re.lastIndex = open.end;
    const m = re.exec(html);
    return m ? { start: m.index, end: m.index + m[0].length } : null;
  }
  let depth = 1;
  let i = open.end;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) return null;
    const tag = parseTag(html, lt);
    if (!tag) {
      i = lt + 1;
      continue;
    }
    if (tag.name === open.name) {
      if (tag.closing) {
        depth--;
        if (depth === 0) return { start: tag.start, end: tag.end };
      } else if (!tag.selfClosing) {
        depth++;
      }
    } else if (!tag.closing && RAW_TEXT_TAGS.has(tag.name)) {
      const close = findClose(html, tag);
      i = close ? close.end : html.length;
      continue;
    }
    i = tag.end;
  }
  return null;
}

// ARIA landmark roles that carry the same boilerplate as the nav,
// header, footer and aside elements. Some documentation sites (the
// Node.js API docs among them) mark navigation up only this way:
// a div with role="navigation" for the sidebar and a div with
// role="main" for the content, with no main or nav element at all.
// Ignoring the roles indexed the full sidebar and table of contents
// into every page, so every page matched every module name and a
// query like "buffer -crypto" returned nothing.
const STRIPPED_ROLES = new Set([
  "navigation", "banner", "contentinfo", "complementary",
]);

function hasRole(tag: Tag, roles: Set<string>): boolean {
  if (!/role/i.test(tag.attrs)) return false;
  const role = parseAttrs(tag.attrs).get("role");
  if (!role) return false;
  return role.toLowerCase().split(/\s+/).some((r) => roles.has(r));
}

// Remove whole elements (script, nav, ...) with their content. Nested
// elements of the same name are removed as one block, a self-closing
// element removes only itself, and an unclosed element removes to the
// end of the input rather than leaking its text into the index.
// Comments are removed first in scan order, so a "<script>" written
// inside a comment cannot swallow the content after it.
function removeElements(
  html: string,
  names: Set<string>,
  stripRoles?: Set<string>,
): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    const tag = parseTag(html, lt);
    if (!tag) {
      out += html.slice(i, lt + 1);
      i = lt + 1;
      continue;
    }
    if (tag.name === "") {
      // Comment or declaration.
      out += html.slice(i, tag.start) + " ";
      i = tag.end;
      continue;
    }
    if (
      !tag.closing &&
      (names.has(tag.name) || (stripRoles !== undefined && hasRole(tag, stripRoles)))
    ) {
      out += html.slice(i, tag.start) + " ";
      // In HTML a self-closing slash on script/style is ignored and the
      // element still runs to its close tag; for the other stripped
      // elements (svg above all) "<svg/>" is an empty element and must
      // not consume the rest of the page.
      if (tag.selfClosing && !RAW_TEXT_TAGS.has(tag.name)) {
        i = tag.end;
      } else {
        const close = findClose(html, tag);
        i = close ? close.end : html.length;
      }
      continue;
    }
    out += html.slice(i, tag.end);
    i = tag.end;
  }
  return out;
}

// Inner HTML of every top-level element with this name, in order. An
// unclosed element runs to the end of the input. Nested elements of the
// same name stay inside their parent, so repeated or nested landmarks
// are neither truncated at the first close nor counted twice.
function elementContents(html: string, name: string): string[] {
  const contents: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    const tag = parseTag(html, lt);
    if (!tag) {
      i = lt + 1;
      continue;
    }
    if (!tag.closing && tag.name === name && !tag.selfClosing) {
      const close = findClose(html, tag);
      contents.push(html.slice(tag.end, close ? close.start : html.length));
      i = close ? close.end : html.length;
      continue;
    }
    if (!tag.closing && (RAW_TEXT_TAGS.has(tag.name) || tag.name === "template")) {
      // A landmark written inside a script string or a template is not
      // page structure.
      const close = findClose(html, tag);
      i = close ? close.end : html.length;
      continue;
    }
    i = tag.end;
  }
  return contents;
}

// Inner HTML of every top-level element carrying this ARIA role, in
// order. The role="main" fallback for pages with no main element.
function elementContentsByRole(html: string, role: string): string[] {
  const contents: string[] = [];
  const wanted = new Set([role]);
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    const tag = parseTag(html, lt);
    if (!tag) {
      i = lt + 1;
      continue;
    }
    if (!tag.closing && !tag.selfClosing && hasRole(tag, wanted)) {
      const close = findClose(html, tag);
      contents.push(html.slice(tag.end, close ? close.start : html.length));
      i = close ? close.end : html.length;
      continue;
    }
    if (!tag.closing && (RAW_TEXT_TAGS.has(tag.name) || tag.name === "template")) {
      const close = findClose(html, tag);
      i = close ? close.end : html.length;
      continue;
    }
    i = tag.end;
  }
  return contents;
}

// Parse an attribute string into a name to value map. Names match
// exactly, so "data-id" never answers for "id" and "data-href" never
// answers for "href", and a value that merely contains "href=" is a
// value, not an attribute. Values are entity-decoded as attribute
// values. Whitespace around "=" is allowed.
function parseAttrs(attrs: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrs)) !== null) {
    const name = (m[1] ?? "").toLowerCase();
    if (!name || out.has(name)) continue;
    let value = m[3] ?? m[4] ?? m[5] ?? "";
    if (m[5] !== undefined && (name === "id" || name === "name") && value.endsWith("/")) {
      value = value.slice(0, -1);
    }
    out.set(name, decodeEntities(value, true));
  }
  return out;
}

function stripTags(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    const tag = parseTag(html, lt);
    if (!tag) {
      out += html.slice(i, lt + 1);
      i = lt + 1;
      continue;
    }
    out += html.slice(i, tag.start) + " ";
    if (!tag.closing && (tag.name === "script" || tag.name === "style")) {
      const close = findClose(html, tag);
      i = close ? close.end : html.length;
    } else {
      i = tag.end;
    }
  }
  return decodeEntities(out).replace(/\s+/g, " ").trim();
}

const STRIPPED_ELEMENTS = new Set([
  "script", "style", "svg", "math", "nav", "header", "footer", "aside",
  "template", "iframe", "object",
]);

export function extractPage(html: string, pageUrl: string): ExtractedPage {
  // Control characters cannot appear in real text; removing them up
  // front means the section markers planted below cannot collide with
  // a literal marker sequence written in the page.
  const input = html.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");

  const titleInner = elementContents(input, "title")[0] ?? "";
  const title = stripTags(titleInner);

  // Prefer the <main> elements when the page has them (documentation
  // sites do); they skip most navigation and footer boilerplate. Fall
  // back to a role="main" landmark, then <article>, then <body>, then
  // to the whole document with the <head> removed so the title is not
  // duplicated into the body.
  let bodyParts = elementContents(input, "main");
  if (bodyParts.length === 0) bodyParts = elementContentsByRole(input, "main");
  if (bodyParts.length === 0) bodyParts = elementContents(input, "article");
  if (bodyParts.length === 0) bodyParts = elementContents(input, "body");
  let body: string;
  if (bodyParts.length > 0) {
    body = bodyParts.join("\n");
  } else {
    body = removeElements(input, new Set(["head"]));
  }
  body = removeElements(body, STRIPPED_ELEMENTS, STRIPPED_ROLES);

  // Headings h1 to h6, one per line so the engine can tell where one
  // heading ends and the next begins.
  const headingParts: string[] = [];
  // Sections: h1 to h6 headings carrying a fragment id, on the heading
  // itself, on an anchor inside it, in a permalink href inside it, or
  // on the parent <section>/<article> the heading opens. A marker is
  // planted at each such heading before flattening, because searching
  // the flat text for the heading words lands on the table of contents,
  // which repeats every heading before the content starts. The marker
  // gives the true offset; markers are removed from the final text and
  // the offsets adjusted for the ones before them.
  const rawSections: { id: string; heading: string }[] = [];
  let marked = "";
  {
    const parents: { name: string; id: string; used: boolean }[] = [];
    let i = 0;
    while (i < body.length) {
      const lt = body.indexOf("<", i);
      if (lt < 0) {
        marked += body.slice(i);
        break;
      }
      const tag = parseTag(body, lt);
      if (!tag) {
        marked += body.slice(i, lt + 1);
        i = lt + 1;
        continue;
      }
      if ((tag.name === "section" || tag.name === "article") && !tag.selfClosing) {
        if (tag.closing) {
          for (let k = parents.length - 1; k >= 0; k--) {
            if (parents[k]?.name === tag.name) {
              parents.length = k;
              break;
            }
          }
        } else {
          parents.push({ name: tag.name, id: parseAttrs(tag.attrs).get("id") ?? "", used: false });
        }
        marked += body.slice(i, tag.end);
        i = tag.end;
        continue;
      }
      const headingMatch = /^h([1-6])$/.exec(tag.name);
      if (headingMatch && !tag.closing) {
        const close = findClose(body, tag);
        const innerEnd = close ? close.start : body.length;
        const inner = body.slice(tag.end, innerEnd);
        const heading = stripTags(inner).replace(/[#¶§]+$/, "").trim();
        if (heading) headingParts.push(heading);
        let id = parseAttrs(tag.attrs).get("id") ?? "";
        if (!id) {
          // Anchor id/name or permalink fragment inside the heading.
          let j = 0;
          while (j < inner.length && !id) {
            const alt = inner.indexOf("<", j);
            if (alt < 0) break;
            const atag = parseTag(inner, alt);
            if (!atag) {
              j = alt + 1;
              continue;
            }
            if (atag.name === "a" && !atag.closing) {
              const attrs = parseAttrs(atag.attrs);
              id = attrs.get("id") ?? attrs.get("name") ?? "";
              if (!id) {
                const href = attrs.get("href") ?? "";
                if (href.startsWith("#") && href.length > 1) {
                  id = href.slice(1);
                  try {
                    id = decodeURIComponent(id);
                  } catch {
                    // keep the raw fragment
                  }
                }
              }
            }
            j = atag.end;
          }
        }
        if (!id) {
          const parent = parents[parents.length - 1];
          if (parent && parent.id && !parent.used) id = parent.id;
        }
        const parent = parents[parents.length - 1];
        if (parent) parent.used = true;
        if (id && heading) {
          const marker = `\u0001${rawSections.length}\u0002`;
          rawSections.push({ id, heading });
          marked += body.slice(i, tag.start) + marker + body.slice(tag.start, close ? close.end : body.length);
        } else {
          marked += body.slice(i, close ? close.end : body.length);
        }
        i = close ? close.end : body.length;
        continue;
      }
      marked += body.slice(i, tag.end);
      i = tag.end;
    }
  }
  const markedText = stripTags(marked);
  // One pass over the marked text: build the final text and record each
  // marker's offset in it, so a missing or repeated marker can never
  // shift the offsets after it.
  const sections: PageSection[] = [];
  let text = "";
  {
    const markerRe = /\u0001(\d+)\u0002/g;
    let last = 0;
    let m: RegExpExecArray | null;
    const seen = new Set<number>();
    while ((m = markerRe.exec(markedText)) !== null) {
      text += markedText.slice(last, m.index);
      const idx = Number(m[1]);
      const raw = rawSections[idx];
      if (raw && !seen.has(idx)) {
        seen.add(idx);
        sections.push({ id: raw.id, heading: raw.heading, offset: text.length });
      }
      last = m.index + m[0].length;
    }
    text += markedText.slice(last);
  }
  // A marker can sit just before the space that flattening left in
  // front of the heading; step over it so the offset is the heading.
  for (const sec of sections) {
    while (text[sec.offset] === " ") sec.offset++;
  }
  const leading = text.length - text.trimStart().length;
  if (leading > 0) {
    text = text.trimStart();
    for (const sec of sections) sec.offset = Math.max(0, sec.offset - leading);
  }
  text = text.trimEnd();
  sections.sort((a, b) => a.offset - b.offset);

  // Links come from the document body, not only the extracted main
  // content: navigation links are boilerplate for the index but they
  // are how the crawler discovers the rest of a documentation tree,
  // and the allowlist bounds where they can lead. Header and footer
  // links stay out: they are version pickers and alternate-format
  // links (the Node.js docs put a "View as JSON" link in the header
  // of every page, which doubled the crawl's request count). Never
  // from scripts, comments or the head, and only web URLs are
  // returned: a javascript:, data: or mailto: href is not a page to
  // crawl.
  const linkParts = elementContents(input, "body");
  const linkSource = removeElements(
    linkParts.length > 0 ? linkParts.join("\n") : removeElements(input, new Set(["head"])),
    new Set(["script", "style", "template", "iframe", "object", "math", "header", "footer"]),
    new Set(["banner", "contentinfo"]),
  );
  const links: string[] = [];
  {
    let i = 0;
    while (i < linkSource.length) {
      const lt = linkSource.indexOf("<", i);
      if (lt < 0) break;
      const tag = parseTag(linkSource, lt);
      if (!tag) {
        i = lt + 1;
        continue;
      }
      if (tag.name === "a" && !tag.closing) {
        const href = parseAttrs(tag.attrs).get("href");
        if (href) {
          try {
            const url = new URL(href, pageUrl);
            if (url.protocol === "http:" || url.protocol === "https:") {
              links.push(url.toString());
            }
          } catch {
            // not a usable URL, skip
          }
        }
      }
      i = tag.end;
    }
  }
  return { title, headings: headingParts.join("\n"), text, links, sections };
}

// ---------- stemming ----------

// Words whose inflections the suffix rules below would split apart or
// merge wrongly. Retrieval needs consistency, not beauty, so each family
// is pinned to one stem.
const STEM_EXCEPTIONS: Record<string, string> = {
  use: "use", uses: "use", used: "use", using: "use",
  go: "go", goes: "go", going: "go", gone: "go",
  analysis: "analys", analyses: "analys",
  news: "news",
  ceiling: "ceiling",
  string: "string", strings: "string",
  family: "famili", families: "famili",
  reply: "repli", replies: "repli",
  apply: "appli", applies: "appli",
  supply: "suppli", supplies: "suppli",
  assembly: "assembli",
  badly: "bad", sadly: "sad",
  this: "this", thus: "thus", yes: "yes",
  series: "series", species: "species",
  data: "data", metadata: "metadata",
};

// Light suffix stemmer. Retrieval needs consistency, not beauty: promise,
// promises and promising all meet at "promis", study and studies at
// "studi", hope, hoped and hoping at "hop", which is what matters.
// (A full Porter stemmer is on the roadmap.)
export function stem(word: string): string {
  const exception = STEM_EXCEPTIONS[word];
  if (exception !== undefined) return exception;
  let w = word;
  if (w.length <= 3) return w;
  let strippedVerbSuffix = false;
  if (w.endsWith("ies") && w.length > 4) w = w.slice(0, -3) + "i";
  else if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("oes") && w.length >= 4) w = w.slice(0, -2);
  else if (w.endsWith("es") && w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith("es") && w.length > 4) w = w.slice(0, -1);
  else if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) w = w.slice(0, -1);
  if (w.endsWith("ing") && w.length >= 5) {
    const base = w.slice(0, -3);
    // "string" and "bring" are not verb forms: a real -ing stem carries
    // a vowel ("running" -> "runn", "promising" -> "promis").
    if (/[aeiouy]/.test(base)) {
      w = base;
      strippedVerbSuffix = true;
    }
  } else if (w.endsWith("ed") && w.length > 4) {
    w = w.slice(0, -2);
    strippedVerbSuffix = true;
  }
  if (w.endsWith("ily") && w.length > 4) w = w.slice(0, -3) + "i";
  else if (w.endsWith("ly") && w.length > 5) w = w.slice(0, -2);
  // Final y after a consonant meets the -ies form: study -> studi,
  // happy -> happi, so happily (above) and happy agree.
  if (w.endsWith("y") && w.length > 3 && !"aeiou".includes(w.charAt(w.length - 2))) {
    w = w.slice(0, -1) + "i";
  }
  // Silent final e: promise -> promis, hope -> hop, so each meets its
  // -ed and -ing forms.
  if (w.endsWith("e") && w.length >= 4) w = w.slice(0, -1);
  // Undouble only where a verb suffix was stripped: running -> run,
  // stopped -> stop, but class stays class and pass stays pass.
  if (
    strippedVerbSuffix &&
    w.length > 3 &&
    w.charAt(w.length - 1) === w.charAt(w.length - 2) &&
    !"aeiou".includes(w.charAt(w.length - 1))
  ) {
    w = w.slice(0, -1);
  }
  return w;
}

// ---------- tokenising ----------

// Letters NFD does not decompose, folded by hand so a query typed with
// the plain spelling still meets the page: aether meets the ligature
// spelling, strasse meets the sharp-s spelling.
const FOLD_MAP: Record<string, string> = {
  æ: "ae", Æ: "ae", œ: "oe", Œ: "oe", ß: "ss", ẞ: "ss",
  ø: "o", Ø: "o", đ: "d", Đ: "d", ð: "d", Ð: "d",
  ł: "l", Ł: "l", þ: "th", Þ: "th", ŋ: "n", Ŋ: "n",
  ħ: "h", Ħ: "h", ı: "i", ŧ: "t", Ŧ: "t",
};

export function foldWord(s: string): string {
  let mapped = "";
  for (const ch of s) mapped += FOLD_MAP[ch] ?? ch;
  return mapped
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .normalize("NFC");
}

export interface TokenDetail {
  // The surface text as written, with its offsets in the source string.
  surface: string;
  start: number;
  end: number;
  // Position among surface tokens, stopwords included. Phrase matching
  // uses it, so words separated by a stopword are not falsely adjacent.
  ordinal: number;
  // Canonical form for phrase comparison: the stem for an ordinary word,
  // the exact folded form for an identifier, the word itself for a
  // stopword.
  term: string;
  // Index terms this surface token contributes. A camelCase or
  // snake_case identifier contributes its exact form and its parts, so
  // "useEffect" is found by "useEffect" and by "use effect". Empty for
  // stopwords and for single letters that are not language names.
  terms: string[];
  stopword: boolean;
}

const SINGLE_LETTER_TERMS = new Set(["c", "r"]);

// Split a camelCase or mixed alphanumeric part: useEffect -> use, effect;
// XMLHttpRequest -> xml, http, request; html5 -> html, 5.
function splitCamel(part: string): string[] {
  const pieces = part
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-zA-Z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-zA-Z])/g, "$1 $2")
    .split(" ")
    .filter(Boolean);
  return pieces.length > 0 ? pieces : [part];
}

function partTerms(part: string, out: Set<string>): void {
  for (const piece of splitCamel(part)) {
    const folded = foldWord(piece);
    if (!folded) continue;
    if (STOPWORDS.has(folded)) continue;
    if (folded.length === 1 && /[a-z]/.test(folded) && !SINGLE_LETTER_TERMS.has(folded)) continue;
    if (folded === "s" || folded === "t") continue;
    out.add(/^[a-z]+$/.test(folded) ? stem(folded) : folded);
  }
}

// Describing a surface form (folding, camel splitting, stemming) is
// the hot path of indexing and of every snippet and phrase check,
// and documentation corpora repeat the same words on every page.
// Memoise by exact surface form; the cache is bounded and simply
// cleared when full, since a miss only costs a recomputation. The
// terms array is copied on the way out because callers append to it
// (the CJK pair term), and a shared array would leak that pair into
// every later occurrence of the character.
const DESCRIBE_CACHE_MAX = 50_000;
const describeCache = new Map<
  string,
  { term: string; terms: string[]; stopword: boolean }
>();

function describeSurface(surface: string): { term: string; terms: string[]; stopword: boolean } {
  const cached = describeCache.get(surface);
  if (cached) {
    return { term: cached.term, terms: [...cached.terms], stopword: cached.stopword };
  }
  const described = describeSurfaceUncached(surface);
  if (describeCache.size >= DESCRIBE_CACHE_MAX) describeCache.clear();
  describeCache.set(surface, described);
  return { term: described.term, terms: [...described.terms], stopword: described.stopword };
}

function describeSurfaceUncached(surface: string): { term: string; terms: string[]; stopword: boolean } {
  const folded = foldWord(surface);
  // Language names written with symbols would otherwise vanish. The
  // scanner only hands these over as standalone tokens, so "abc++" is
  // not C++ and "abc#" is not C#.
  if (/^c\+\+\d*$/.test(folded)) return { term: "cpp", terms: ["cpp"], stopword: false };
  if (/^c#\d*$/.test(folded)) return { term: "csharp", terms: ["csharp"], stopword: false };
  if (/^f#\d*$/.test(folded)) return { term: "fsharp", terms: ["fsharp"], stopword: false };
  if (folded === ".net") return { term: "dotnet", terms: ["dotnet"], stopword: false };
  // Contractions: "can't" is cannot, not the fragments "can" and "t".
  // The negation is the searchable part.
  if (/n['’]t$/i.test(surface)) {
    return { term: "not", terms: ["not"], stopword: false };
  }
  const contraction = /^(.+?)['’](?:s|re|ve|ll|d|m)$/i.exec(surface);
  const base = contraction ? (contraction[1] ?? surface) : surface;
  const foldedBase = foldWord(base);
  if (STOPWORDS.has(foldedBase)) {
    return { term: foldedBase, terms: [], stopword: true };
  }
  if (/[._-]/.test(foldedBase)) {
    // Identifier, dotted name, version or hyphenated word: index the
    // exact form and every part. An error code is found by its exact
    // name and by its words; a version by its exact number.
    const terms = new Set<string>([foldedBase]);
    if (foldedBase.endsWith(".net")) terms.add("dotnet");
    for (const part of foldedBase.split(/[._-]+/)) {
      if (!part) continue;
      if (part.length >= 2 && !STOPWORDS.has(part)) terms.add(part);
      partTerms(part, terms);
    }
    return { term: foldedBase, terms: [...terms], stopword: false };
  }
  const pieces = splitCamel(base);
  if (pieces.length > 1 && /[a-zA-Z]/.test(base) && !/^\d+$/.test(foldedBase)) {
    const terms = new Set<string>([foldedBase]);
    for (const piece of pieces) partTerms(piece, terms);
    const term = /^[a-z]+$/.test(foldedBase) ? foldedBase : foldedBase;
    return { term, terms: [...terms], stopword: false };
  }
  if (foldedBase.length === 1 && /[a-z]/.test(foldedBase) && !SINGLE_LETTER_TERMS.has(foldedBase)) {
    // Stray single letters are noise; C and R are language names.
    return { term: foldedBase, terms: [], stopword: false };
  }
  const term = /^[a-z]+$/.test(foldedBase) ? stem(foldedBase) : foldedBase;
  return { term, terms: [term], stopword: false };
}

// Surface tokens in order, with offsets. One linear scan, no pattern
// that can backtrack over a long alphanumeric run.
const TOKEN_RE =
  /(?<![\p{L}\p{N}_])(?:[cCＣｃ](?:\+\+|＋＋|#|＃)\d*|[fFＦｆ](?:#|＃)\d*|[.．]net)(?![\p{L}\p{N}_])|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]|[\p{L}\p{M}\p{N}]+(?:[._-][\p{L}\p{M}\p{N}]+)*(?:['’][\p{L}]+)?/giu;

const CJK_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]$/;

export function tokenizeDetailed(text: string, maxChars = 1_000_000): TokenDetail[] {
  const source = text.length > maxChars ? text.slice(0, maxChars) : text;
  const out: TokenDetail[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(source)) !== null) {
    const surface = m[0];
    if (!surface) {
      TOKEN_RE.lastIndex++;
      continue;
    }
    const described = describeSurface(surface);
    out.push({
      surface,
      start: m.index,
      end: m.index + surface.length,
      ordinal: out.length,
      term: described.term,
      terms: described.terms,
      stopword: described.stopword,
    });
  }
  // Chinese and Japanese write without spaces: a single character is a
  // weak term, an adjacent pair is a word. Each character token also
  // carries the pair starting at it, so a two-character query word
  // matches the same two characters in a page.
  for (let i = 0; i + 1 < out.length; i++) {
    const a = out[i];
    const b = out[i + 1];
    if (a && b && CJK_RE.test(a.surface) && CJK_RE.test(b.surface) && a.end === b.start) {
      const pair = a.surface + b.surface;
      if (!a.terms.includes(pair)) a.terms.push(pair);
    }
  }
  return out;
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const token of tokenizeDetailed(text)) out.push(...token.terms);
  return out;
}
