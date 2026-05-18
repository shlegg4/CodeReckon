#include <tree_sitter/api.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <memory>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <system_error>
#include <unordered_set>
#include <vector>

// Build:
//   cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
//   cmake --build build --config Release
//
// Run:
//   ./build/reckoner path/to/repository

extern "C" const TSLanguage *tree_sitter_cpp();

namespace {

struct MethodInfo {
    std::string name;
    uint32_t start_line{};
    uint32_t start_column{};
    uint32_t end_line{};
    uint32_t end_column{};
};

struct ClassInfo {
    std::string name;
    uint32_t start_line{};
    uint32_t start_column{};
    uint32_t end_line{};
    uint32_t end_column{};
    std::vector<MethodInfo> methods;
};

struct Analysis {
    std::string file;
    uint32_t loc{};
    std::vector<ClassInfo> classes;
    std::vector<MethodInfo> functions;
};

struct ParserDeleter {
    void operator()(TSParser *parser) const {
        ts_parser_delete(parser);
    }
};

struct TreeDeleter {
    void operator()(TSTree *tree) const {
        ts_tree_delete(tree);
    }
};

using ParserPtr = std::unique_ptr<TSParser, ParserDeleter>;
using TreePtr = std::unique_ptr<TSTree, TreeDeleter>;
namespace fs = std::filesystem;

const std::unordered_set<std::string> kSupportedExtensions{
    ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".ts",
};

std::string read_file(const std::string &path) {
    std::ifstream input(path, std::ios::binary);
    if (!input) {
        throw std::runtime_error("failed to open input file");
    }

    std::ostringstream buffer;
    buffer << input.rdbuf();
    return buffer.str();
}

std::string lower_copy(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(), [](unsigned char ch) {
        return static_cast<char>(std::tolower(ch));
    });
    return value;
}

bool is_supported_file(const fs::path &path) {
    return kSupportedExtensions.contains(lower_copy(path.extension().string()));
}

bool should_skip_directory(const fs::path &path) {
    const std::string name = path.filename().string();
    return name == "node_modules" || (!name.empty() && name.front() == '.');
}

std::string node_text(TSNode node, std::string_view source) {
    const uint32_t start = ts_node_start_byte(node);
    const uint32_t end = ts_node_end_byte(node);
    if (start > end || end > source.size()) {
        return {};
    }
    return std::string(source.substr(start, end - start));
}

bool is_named_identifier(TSNode node) {
    const std::string_view type = ts_node_type(node);
    return type == "identifier" || type == "field_identifier" ||
           type == "type_identifier" || type == "destructor_name" ||
           type == "operator_name";
}

TSNode null_node() {
    return {};
}

bool has_node(TSNode node) {
    return !ts_node_is_null(node);
}

TSNode child_by_field(TSNode node, const char *field) {
    return ts_node_child_by_field_name(node, field, static_cast<uint32_t>(std::char_traits<char>::length(field)));
}

TSNode find_first_identifier(TSNode node) {
    if (!has_node(node)) {
        return null_node();
    }
    if (is_named_identifier(node)) {
        return node;
    }

    TSTreeCursor cursor = ts_tree_cursor_new(node);
    if (!ts_tree_cursor_goto_first_child(&cursor)) {
        ts_tree_cursor_delete(&cursor);
        return null_node();
    }

    do {
        TSNode found = find_first_identifier(ts_tree_cursor_current_node(&cursor));
        if (has_node(found)) {
            ts_tree_cursor_delete(&cursor);
            return found;
        }
    } while (ts_tree_cursor_goto_next_sibling(&cursor));

    ts_tree_cursor_delete(&cursor);
    return null_node();
}

TSNode find_declarator_name(TSNode node) {
    if (!has_node(node)) {
        return null_node();
    }

    const std::string_view type = ts_node_type(node);
    if (is_named_identifier(node) || type == "qualified_identifier") {
        return node;
    }

    TSNode declarator = child_by_field(node, "declarator");
    if (has_node(declarator)) {
        TSNode nested = find_declarator_name(declarator);
        if (has_node(nested)) {
            return nested;
        }
    }

    TSNode name = child_by_field(node, "name");
    if (has_node(name)) {
        TSNode nested = find_declarator_name(name);
        if (has_node(nested)) {
            return nested;
        }
    }

    const uint32_t child_count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < child_count; ++i) {
        TSNode child = ts_node_named_child(node, i);
        const std::string_view child_type = ts_node_type(child);
        if (child_type == "parameter_list" || child_type == "compound_statement") {
            continue;
        }
        TSNode nested = find_declarator_name(child);
        if (has_node(nested)) {
            return nested;
        }
    }

    return null_node();
}

std::string class_name(TSNode class_node, std::string_view source) {
    TSNode name = child_by_field(class_node, "name");
    if (!has_node(name)) {
        name = find_first_identifier(class_node);
    }
    return has_node(name) ? node_text(name, source) : "";
}

std::string function_name(TSNode function_node, std::string_view source) {
    TSNode declarator = child_by_field(function_node, "declarator");
    TSNode name = find_declarator_name(declarator);
    return has_node(name) ? node_text(name, source) : "";
}

MethodInfo make_method(TSNode node, std::string name) {
    const TSPoint start = ts_node_start_point(node);
    const TSPoint end = ts_node_end_point(node);
    return MethodInfo{
        std::move(name),
        start.row + 1,
        start.column + 1,
        end.row + 1,
        end.column + 1,
    };
}

ClassInfo make_class(TSNode node, std::string name) {
    const TSPoint start = ts_node_start_point(node);
    const TSPoint end = ts_node_end_point(node);
    return ClassInfo{
        std::move(name),
        start.row + 1,
        start.column + 1,
        end.row + 1,
        end.column + 1,
        {},
    };
}

void walk(TSNode node, std::string_view source, Analysis &analysis, std::optional<std::size_t> current_class) {
    const std::string_view type = ts_node_type(node);

    std::optional<std::size_t> class_context = current_class;
    if (type == "class_specifier") {
        analysis.classes.push_back(make_class(node, class_name(node, source)));
        class_context = analysis.classes.size() - 1;
    } else if (type == "function_definition") {
        MethodInfo function = make_method(node, function_name(node, source));
        if (class_context.has_value()) {
            analysis.classes[*class_context].methods.push_back(std::move(function));
        } else {
            analysis.functions.push_back(std::move(function));
        }
    }

    TSTreeCursor cursor = ts_tree_cursor_new(node);
    if (ts_tree_cursor_goto_first_child(&cursor)) {
        do {
            walk(ts_tree_cursor_current_node(&cursor), source, analysis, class_context);
        } while (ts_tree_cursor_goto_next_sibling(&cursor));
    }
    ts_tree_cursor_delete(&cursor);
}

std::string json_escape(std::string_view value) {
    std::string out;
    out.reserve(value.size() + 8);
    for (const unsigned char c : value) {
        switch (c) {
            case '"':
                out += "\\\"";
                break;
            case '\\':
                out += "\\\\";
                break;
            case '\b':
                out += "\\b";
                break;
            case '\f':
                out += "\\f";
                break;
            case '\n':
                out += "\\n";
                break;
            case '\r':
                out += "\\r";
                break;
            case '\t':
                out += "\\t";
                break;
            default:
                if (c < 0x20) {
                    constexpr char hex[] = "0123456789abcdef";
                    out += "\\u00";
                    out += hex[(c >> 4) & 0x0f];
                    out += hex[c & 0x0f];
                } else {
                    out += static_cast<char>(c);
                }
        }
    }
    return out;
}

void write_range(std::ostream &out, const MethodInfo &item) {
    out << "\"range\":{\"start\":{\"line\":" << item.start_line
        << ",\"column\":" << item.start_column
        << "},\"end\":{\"line\":" << item.end_line
        << ",\"column\":" << item.end_column << "}}";
}

void write_range(std::ostream &out, const ClassInfo &item) {
    out << "\"range\":{\"start\":{\"line\":" << item.start_line
        << ",\"column\":" << item.start_column
        << "},\"end\":{\"line\":" << item.end_line
        << ",\"column\":" << item.end_column << "}}";
}

void write_method(std::ostream &out, const MethodInfo &method) {
    out << "{\"name\":\"" << json_escape(method.name) << "\",";
    write_range(out, method);
    out << "}";
}

void write_json(std::ostream &out, const Analysis &analysis) {
    out << "{\"file\":\"" << json_escape(analysis.file) << "\",\"loc\":" << analysis.loc << ",\"classes\":[";
    for (std::size_t i = 0; i < analysis.classes.size(); ++i) {
        const ClassInfo &klass = analysis.classes[i];
        if (i != 0) {
            out << ",";
        }
        out << "{\"name\":\"" << json_escape(klass.name) << "\",";
        write_range(out, klass);
        out << ",\"methods\":[";
        for (std::size_t j = 0; j < klass.methods.size(); ++j) {
            if (j != 0) {
                out << ",";
            }
            write_method(out, klass.methods[j]);
        }
        out << "]}";
    }
    out << "],\"functions\":[";
    for (std::size_t i = 0; i < analysis.functions.size(); ++i) {
        if (i != 0) {
            out << ",";
        }
        write_method(out, analysis.functions[i]);
    }
    out << "]}";
}

std::optional<Analysis> analyze_file(TSParser *parser, const fs::path &path) {
    try {
        const std::string source = read_file(path.string());
        TreePtr tree(ts_parser_parse_string(
            parser,
            nullptr,
            source.data(),
            static_cast<uint32_t>(source.size())));
        if (!tree) {
            std::cerr << "reckoner: failed to parse " << path << "\n";
            return std::nullopt;
        }

        Analysis analysis;
        analysis.file = path.string();
        analysis.loc = static_cast<uint32_t>(std::count(source.begin(), source.end(), '\n') + 1);
        walk(ts_tree_root_node(tree.get()), source, analysis, std::nullopt);
        return analysis;
    } catch (const std::exception &error) {
        std::cerr << "reckoner: skipped " << path << ": " << error.what() << "\n";
        return std::nullopt;
    }
}

std::vector<Analysis> analyze_path(TSParser *parser, const fs::path &target) {
    std::vector<Analysis> analyses;

    if (fs::is_regular_file(target)) {
        if (is_supported_file(target)) {
            if (auto analysis = analyze_file(parser, target)) {
                analyses.push_back(std::move(*analysis));
            }
        }
        return analyses;
    }

    if (!fs::is_directory(target)) {
        throw std::runtime_error("target is not a file or directory");
    }

    fs::recursive_directory_iterator iterator(
        target,
        fs::directory_options::skip_permission_denied);
    const fs::recursive_directory_iterator end;

    for (; iterator != end; ++iterator) {
        const fs::directory_entry &entry = *iterator;
        std::error_code error;

        if (entry.is_directory(error)) {
            if (should_skip_directory(entry.path())) {
                iterator.disable_recursion_pending();
            }
            continue;
        }

        if (!entry.is_regular_file(error) || !is_supported_file(entry.path())) {
            continue;
        }

        if (auto analysis = analyze_file(parser, entry.path())) {
            analyses.push_back(std::move(*analysis));
        }
    }

    return analyses;
}

void write_json_array(std::ostream &out, const std::vector<Analysis> &analyses) {
    out << "[";
    for (std::size_t i = 0; i < analyses.size(); ++i) {
        if (i != 0) {
            out << ",";
        }
        write_json(out, analyses[i]);
    }
    out << "]\n";
}

}  // namespace

int main(int argc, char **argv) {
    if (argc != 2) {
        std::cerr << "usage: reckoner <source-file-or-directory>\n";
        return 2;
    }

    try {
        ParserPtr parser(ts_parser_new());
        if (!parser) {
            std::cerr << "failed to create tree-sitter parser\n";
            return 1;
        }

        if (!ts_parser_set_language(parser.get(), tree_sitter_cpp())) {
            std::cerr << "failed to load tree-sitter-cpp grammar\n";
            return 1;
        }

        const fs::path target = fs::absolute(argv[1]);
        const std::vector<Analysis> analyses = analyze_path(parser.get(), target);
        write_json_array(std::cout, analyses);
        return 0;
    } catch (const std::exception &error) {
        std::cerr << "reckoner: " << error.what() << "\n";
        return 1;
    }
}
