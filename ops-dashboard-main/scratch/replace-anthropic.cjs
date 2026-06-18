const fs = require('fs');
const file = 'src/modules/ai-lister/image-generator.js';
let content = fs.readFileSync(file, 'utf8');

const regex = /const \{ default: Anthropic \} = await import\("@anthropic-ai\/sdk"\);[\s\S]*?const parsed = JSON\.parse\(response\.content\[0\]\.text\);/;

const replacement = `const { default: OpenAI } = await import("openai");
    const openai = new OpenAI();
    const pngBuffer = await sharp(refBuffer).png().toBuffer();
    const imgBase64 = pngBuffer.toString("base64");

    const colorDescText = colorName && !colorName.toLowerCase().startsWith("default")
      ? \` variant (color: "\${colorName}")\`
      : "";

    const response = await openai.chat.completions.create({
      model: "gpt-4o",
      max_tokens: 600,
      response_format: { type: "json_object" },
      messages: [{
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: \`data:image/png;base64,\${imgBase64}\` },
          },
          {
            type: "text",
            text: \`Analyze this \${lampType.replace(/_/g, " ")}\${colorDescText} very carefully and perform a deep analysis. Extract ONLY what is visible:

1. SHAPE_STRUCTURE: The exact physical shape, outline curves, frame thickness, mount style, shade style, and overall structural geometry.
2. SIZE_PROPORTIONS: Relative dimensions, scale, and proportions of key parts (e.g. "height is 1.5 times the width", "globe diameter is 40% of height").
3. MATERIAL_TEXTURE: Exact materials, finish, and surface texture (e.g. "smooth brushed brass with high metallic sheen", "textured matte black powder-coated iron", "milky frosted glass").
4. LIGHTING_CONDITIONS: How lighting interacts with the product (e.g. frosted opacity, specular highlights, key light angle).
5. COLOR_ACCURACY: Exact color shades, tones, and metallic accents of each part of the fixture (canopy, body, brackets, frame, shade).
6. UNIQUE_DETAILS: Any unique design details, screws, hinges, loops, joints, wire, or holes.
7. LIGHT_DIRECTION: How does light emit? Must be exactly one of: "bidirectional_up_down", "downward_only", "upward_only", "omnidirectional", "forward_only".

JSON ONLY format:
{"shape_structure":"","size_proportions":"","material_texture":"","lighting_conditions":"","color_accuracy":"","unique_details":"","light_direction":""}\`,
          }
        ]
      }]
    });

    const parsed = JSON.parse(response.choices[0].message.content);`;

content = content.replace(regex, replacement);
fs.writeFileSync(file, content);
console.log("Successfully replaced Anthropic with OpenAI in image-generator.js");
